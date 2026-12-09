# Mysql性能调优实践总结
## 一、前言
基于对Mysql架构的整体理解，对Mysql进行性能调优，力求对Mysql的掌握更进一步！

## 二、实验环境和数据准备

### 2.1 环境确认
```sql
SELECT VERSION() AS version,
       @@innodb_buffer_pool_size / 1024 / 1024 AS buffer_pool_mb,
       @@innodb_flush_log_at_trx_commit AS flush_log,
       @@sync_binlog AS sync_binlog,
       @@innodb_redo_log_capacity / 1024 / 1024 AS redo_mb,
       @@max_connections AS max_connections;
```
ps: `@@`用法含义————读取 MySQL 系统变量。

```text
+---------+----------------+-----------+-------------+---------+-----------------+
| version | buffer_pool_mb | flush_log | sync_binlog | redo_mb | max_connections |
+---------+----------------+-----------+-------------+---------+-----------------+
| 9.7.1   |            128 |         1 |           1 |     100 |             151 |
+---------+----------------+-----------+-------------+---------+-----------------+
```
**逐列解释：**
- version：MySQL 服务端版本
- buffer_pool_mb：Buffer Pool 缓冲池大小
- flush_log：Redo Log 刷盘策略
- sync_binlog：Binlog 刷盘策略
- redo_mb：InnoDB Redo Log 总容量
- max_connections：MySQL 最大允许同时连接数

### 2.2 建表和造数据
```sql
DROP DATABASE IF EXISTS perf_lab;
CREATE DATABASE perf_lab
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

USE perf_lab;

CREATE TABLE digits (d TINYINT NOT NULL PRIMARY KEY) ENGINE = InnoDB;
INSERT INTO digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9);

CREATE TABLE users (
  id         INT UNSIGNED     NOT NULL,
  name       VARCHAR(32)      NOT NULL,
  city       VARCHAR(16)      NOT NULL,
  age        TINYINT UNSIGNED NOT NULL,
  status     TINYINT UNSIGNED NOT NULL,
  created_at DATETIME         NOT NULL,
  PRIMARY KEY (id)
) ENGINE = InnoDB;

CREATE TABLE orders (
  id         INT UNSIGNED     NOT NULL,
  user_id    INT UNSIGNED     NOT NULL,
  status     TINYINT UNSIGNED NOT NULL,
  amount     DECIMAL(10,2)    NOT NULL,
  channel    TINYINT UNSIGNED NOT NULL,
  created_at DATETIME         NOT NULL,
  remark     VARCHAR(32)      NOT NULL,
  PRIMARY KEY (id)
) ENGINE = InnoDB;

CREATE TABLE order_items (
  order_id   INT UNSIGNED  NOT NULL,
  item_id    TINYINT UNSIGNED NOT NULL,
  product_id INT UNSIGNED  NOT NULL,
  qty        TINYINT UNSIGNED NOT NULL,
  price      DECIMAL(10,2) NOT NULL,
  PRIMARY KEY (order_id, item_id)
) ENGINE = InnoDB;
```

先建表、只保留主键，再灌数据，最后加二级索引。这样装载最快，也方便对比“有索引/无索引”的写放大。

数据分布刻意做倾斜：

| 表 | 行数 | 关键分布 |
|---|---:|---|
| `users` | 1,000,000 | 20 个城市；年龄 18–77；`status = id % 3` |
| `orders` | 10,000,000 | `status`：70% / 15% / 10% / 5%；时间跨 24 个月；`user_id` 分散到 100 万用户 |
| `order_items` | 10,000,000 | 前 500 万个订单，每个 2 条明细；`product_id` 10 万量级 |

`order_items` 不是每个订单都有（1–5,000,000 有，5,000,001–10,000,000 没有），JOIN/聚合时会明确加过滤条件，避免误读。

**灌数据：**
`digits` 是 10 行的“数字表”，用交叉连接生成连续整数。1M 用 6 路交叉，10M 用 7 路交叉：

```sql
-- 1,000,000 users
SET SESSION sql_log_bin = 0;

INSERT INTO users (id, name, city, age, status, created_at)
SELECT n,
       CONCAT('user_', LPAD(n, 7, '0')),
       ELT(1 + (n - 1) % 20,
           '北京','上海','广州','深圳','杭州',
           '成都','武汉','西安','南京','重庆',
           '苏州','天津','长沙','郑州','东莞',
           '青岛','合肥','佛山','宁波','昆明'),
       18 + (n * 7) % 60,
       n % 3,
       TIMESTAMP('2023-01-01 00:00:00')
         + INTERVAL (n % 730) DAY
         + INTERVAL ((n * 37) % 86400) SECOND
FROM (
  SELECT a.d + b.d*10 + c.d*100 + d.d*1000 + e.d*10000 + f.d*100000 + 1 AS n
  FROM digits a
  CROSS JOIN digits b
  CROSS JOIN digits c
  CROSS JOIN digits d
  CROSS JOIN digits e
  CROSS JOIN digits f
) x;
```

```sql
-- 10,000,000 orders
SET SESSION sql_log_bin = 0;

INSERT INTO orders (id, user_id, status, amount, channel, created_at, remark)
SELECT n,
       1 + (n * 37) % 1000000,
       CASE WHEN n % 100 < 70 THEN 0
            WHEN n % 100 < 85 THEN 1
            WHEN n % 100 < 95 THEN 2
            ELSE 3 END,
       ROUND(((n * 37) % 100000) / 100, 2),
       1 + n % 5,
       TIMESTAMP('2024-01-01 00:00:00')
         + INTERVAL (n % 730) DAY
         + INTERVAL ((n * 37) % 86400) SECOND,
       CONCAT('order-', n % 1000)
FROM (
  SELECT a.d + b.d*10 + c.d*100 + d.d*1000 + e.d*10000
       + f.d*100000 + g.d*1000000 + 1 AS n
  FROM digits a
  CROSS JOIN digits b
  CROSS JOIN digits c
  CROSS JOIN digits d
  CROSS JOIN digits e
  CROSS JOIN digits f
  CROSS JOIN digits g
) x;
```

```sql
-- 10,000,000 order_items：前 500 万订单，每单 2 条
SET SESSION sql_log_bin = 0;

INSERT INTO order_items (order_id, item_id, product_id, qty, price)
SELECT 1 + FLOOR((n - 1) / 2),
       1 + (n - 1) % 2,
       1 + (n * 37) % 100000,
       1 + n % 3,
       ROUND(((n * 53) % 100000) / 100, 2)
FROM (
  SELECT a.d + b.d*10 + c.d*100 + d.d*1000 + e.d*10000
       + f.d*100000 + g.d*1000000 + 1 AS n
  FROM digits a
  CROSS JOIN digits b
  CROSS JOIN digits c
  CROSS JOIN digits d
  CROSS JOIN digits e
  CROSS JOIN digits f
  CROSS JOIN digits g
) x;
```

然后加二级索引：

```sql
ALTER TABLE users
  ADD INDEX idx_city_created (city, created_at),
  ADD INDEX idx_status (status),
  ADD INDEX idx_created (created_at);

ALTER TABLE orders
  ADD INDEX idx_user_created (user_id, created_at),
  ADD INDEX idx_status_created (status, created_at),
  ADD INDEX idx_created (created_at),
  ADD INDEX idx_amount (amount);

ALTER TABLE order_items
  ADD INDEX idx_product (product_id);
```

```sql
SELECT table_name,
       table_rows,
       ROUND(data_length / 1024 / 1024, 1) AS data_mb,
       ROUND(index_length / 1024 / 1024, 1) AS index_mb
FROM information_schema.tables
WHERE table_schema = 'perf_lab'
ORDER BY table_name;
```

```text
+-------------+------------+---------+----------+
| TABLE_NAME  | TABLE_ROWS | data_mb | index_mb |
+-------------+------------+---------+----------+
| order_items |   22501648 |  1135.0 |    159.7 |
| orders      |   30125417 |  2055.0 |    693.8 |
| users       |    1048866 |   137.7 |     53.6 |
+-------------+------------+---------+----------+
```
**注意：**
- `TABLE_ROWS` 是**采样估算**，不是精确行数。
- `orders` 估算 3012 万，实际 1000 万；
- `order_items` 估算 2250 万，实际 1000 万。
- 这个偏差本身会影响优化器


## 三、执行计划与索引访问路径
> 同一条 SQL，为什么加了索引还是慢？执行计划到底怎么读？索引带来的收益怎么量化？
### 3.1 “加了索引仍然不理想”的 SQL
```sql
SELECT *
FROM orders
WHERE status = 0
  AND created_at >= '2025-06-01'
ORDER BY created_at DESC
LIMIT 20;
```

直觉：`status` 有索引 `idx_status_created(status, created_at)`，`created_at` 也在索引里，应该很快。

实际：
```text
-> Limit: 20 row(s)
   (cost=409261 rows=20) (actual time=143..143 rows=20 loops=1)
    -> Filter: (orders.status = 0)
       (cost=409261 rows=587098) (actual time=143..143 rows=20 loops=1)
        -> Index range scan on orders using idx_created
           over ('2025-06-01' <= created_at) (reverse)
           (actual time=143..143 rows=27 loops=1)
```

**Explain结果解读：**
- **using idx_created：** InnoDB 会利用 created_at 的 B+Tree 索引定位数据。
- **reverse:** 普通 B+Tree 索引默认按照 created_at 升序组织, 要求DESC可以反向扫描
- **Filter：** 索引列只有created_at，status是通过Filter算子进行筛选
- **Limit：** 可以让底层执行算子提前终止工作，限制20条
- **actual time:** 这样去看的：首次产生结果的时间 .. 最后产生结果的时间
- **loops；** 表示当前执行算子实际被执行了多少次。

**什么是算子？** ———— 在数据库和计算机科学中，“算子”（Operator）本质上是一个独立的数据处理单元（执行步骤），可以把它类比为工厂流水线上的一个个工位：每个工位接收上游传来的数据，完成一项特定的加工任务，再把结果交给下一个工位。

优化器没有选 `idx_status_created`，而是选了 `idx_created`。这是因为 `status=0` 占 70%，用 `status` 索引反而要扫 700 万条；沿 `created_at` 倒序找最近的数据更便宜。

### 3.2 执行计划的三种读法
#### 3.2.1 EXPLAIN默认TREE
```sql
EXPLAIN SELECT * FROM orders WHERE id = 1234567;
```
输出结果是一颗**算子树**：
```text
-> Rows fetched before execution
   (cost=0..0 rows=1) (actual time=565e-6..646e-6 rows=1 loops=1)
```


MySQL 9.7 的 `@@explain_format=TREE`；8.0/8.4 默认 `TRADITIONAL`。本文需要看列时统一加 `FORMAT=TRADITIONAL`。

#### 3.2.2 TRADITIONAL：看 `type/key/key_len/rows/Extra`
```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM orders
WHERE user_id = 12345
ORDER BY created_at DESC
LIMIT 20;
```
输出结果：
```text
+----+-------------+--------+------------+------+------------------+------------------+---------+-------+------+----------+---------------------+
| id | select_type | table  | partitions | type | possible_keys    | key              | key_len | ref   | rows | filtered | Extra               |
+----+-------------+--------+------------+------+------------------+------------------+---------+-------+------+----------+---------------------+
|  1 | SIMPLE      | orders | NULL       | ref  | idx_user_created | idx_user_created | 4       | const |   10 |   100.00 | Backward index scan |
+----+-------------+--------+------------+------+------------------+------------------+---------+-------+------+----------+---------------------+
```
结果分析：

| 字段                          | 这条 SQL 的含义                              |
| --------------------------- | --------------------------------------- |
| `type=ref`                  | 用等值条件查找，不是全表                            |
| `key=idx_user_created`      | 用了 `(user_id, created_at)`              |
| `key_len=4`                 | 只用到了 `user_id`；`created_at` 用于排序，不是范围定位 |
| `rows=10`                   | 估算 10 行                                 |
| `Extra=Backward index scan` | 反向扫索引，满足 `ORDER BY created_at DESC`     |


#### 3.2.3 `EXPLAIN ANALYZE`：看实际行数和时间
```sql
EXPLAIN ANALYZE
SELECT * FROM orders
WHERE user_id = 12345
ORDER BY created_at DESC
LIMIT 20;
```

```text
-> Limit: 20 row(s)
   (cost=10.8 rows=10) (actual time=2.83..6.15 rows=10 loops=1)
    -> Index lookup on orders using idx_user_created (user_id = 12345) (reverse)
       (cost=10.8 rows=10) (actual time=2.83..6.14 rows=10 loops=1)
```

注：加了ANALYZE会真实执行

#### 3.2.4 `optimizer_trace`：看候选和代价

```sql
SET optimizer_trace = 'enabled=on';

EXPLAIN
SELECT * FROM orders
WHERE status = 0
  AND created_at >= '2025-06-01'
ORDER BY created_at DESC
LIMIT 20;

SELECT TRACE
FROM information_schema.OPTIMIZER_TRACE;

SET optimizer_trace = 'enabled=off';
```
输出结果：
```json
{
  "steps": [
    {
      "join_preparation": {
        "select#": 1,
        "steps": [
          {
            "expanded_query": "/* select#1 */ select `orders`.`id` AS `id`,`orders`.`user_id` AS `user_id`,`orders`.`status` AS `status`,`orders`.`amount` AS `amount`,`orders`.`channel` AS `channel`,`orders`.`created_at` AS `created_at`,`orders`.`remark` AS `remark` from `orders` where ((`orders`.`status` = 0) and (`orders`.`created_at` >= '2025-06-01')) order by `orders`.`created_at` desc limit 20"
          }
        ]
      }
    },
    {
      "join_optimization": {
        "select#": 1,
        "steps": [
          {
            "condition_processing": {
              "condition": "WHERE",
              "original_condition": "((`orders`.`status` = 0) and (`orders`.`created_at` >= '2025-06-01'))",
              "steps": [
                {
                  "transformation": "equality_propagation",
                  "resulting_condition": "((`orders`.`created_at` >= '2025-06-01') and multiple equal(0, `orders`.`status`))"
                },
                {
                  "transformation": "constant_propagation",
                  "resulting_condition": "((`orders`.`created_at` >= '2025-06-01') and multiple equal(0, `orders`.`status`))"
                },
                {
                  "transformation": "trivial_condition_removal",
                  "resulting_condition": "((`orders`.`created_at` >= TIMESTAMP'2025-06-01 00:00:00') and multiple equal(0, `orders`.`status`))"
                }
              ]
            }
          },
          {
            "substitute_generated_columns": {
            }
          },
          {
            "table_dependencies": [
              {
                "table": "`orders`",
                "row_may_be_null": false,
                "map_bit": 0,
                "depends_on_map_bits": [
                ]
              }
            ]
          },
          {
            "ref_optimizer_key_uses": [
              {
                "table": "`orders`",
                "field": "status",
                "equals": "0",
                "null_rejecting": true
              }
            ]
          },
          {
            "rows_estimation": [
              {
                "table": "`orders`",
                "range_analysis": {
                  "table_scan": {
                    "rows": 26921074,
                    "cost": 2.82218e+06
                  },
                  "potential_range_indexes": [
                    {
                      "index": "PRIMARY",
                      "usable": false,
                      "cause": "not_applicable"
                    },
                    {
                      "index": "idx_user_created",
                      "usable": false,
                      "cause": "not_applicable"
                    },
                    {
                      "index": "idx_status_created",
                      "usable": true,
                      "key_parts": [
                        "status",
                        "created_at",
                        "id"
                      ]
                    },
                    {
                      "index": "idx_created",
                      "usable": true,
                      "key_parts": [
                        "created_at",
                        "id"
                      ]
                    },
                    {
                      "index": "idx_amount",
                      "usable": false,
                      "cause": "not_applicable"
                    }
                  ],
                  "setup_range_conditions": [
                  ],
                  "group_index_skip_scan": {
                    "chosen": false,
                    "cause": "not_group_by_or_distinct"
                  },
                  "skip_scan_range": {
                    "potential_skip_scan_indexes": [
                      {
                        "index": "idx_status_created",
                        "usable": false,
                        "cause": "query_references_nonkey_column"
                      },
                      {
                        "index": "idx_created",
                        "usable": false,
                        "cause": "query_references_nonkey_column"
                      }
                    ]
                  },
                  "analyzing_range_alternatives": {
                    "range_scan_alternatives": [
                      {
                        "index": "idx_status_created",
                        "ranges": [
                          "status = 0 AND '2025-06-01 00:00:00' <= created_at"
                        ],
                        "index_dives_for_eq_ranges": true,
                        "rowid_ordered": false,
                        "using_mrr": true,
                        "index_only": false,
                        "in_memory": 0,
                        "rows": 4014438,
                        "cost": 4.11434e+06,
                        "chosen": false,
                        "cause": "cost"
                      },
                      {
                        "index": "idx_created",
                        "ranges": [
                          "'2025-06-01 00:00:00' <= created_at"
                        ],
                        "index_dives_for_eq_ranges": true,
                        "rowid_ordered": false,
                        "using_mrr": true,
                        "index_only": false,
                        "in_memory": 0,
                        "rows": 5870978,
                        "cost": 6.01605e+06,
                        "chosen": false,
                        "cause": "cost"
                      }
                    ],
                    "analyzing_roworder_intersect": {
                      "usable": false,
                      "cause": "too_few_roworder_scans"
                    }
                  }
                }
              }
            ]
          },
          {
            "considered_execution_plans": [
              {
                "plan_prefix": [
                ],
                "table": "`orders`",
                "best_access_path": {
                  "considered_access_paths": [
                    {
                      "access_type": "ref",
                      "index": "idx_status_created",
                      "chosen": false,
                      "cause": "range_uses_more_keyparts"
                    },
                    {
                      "rows_to_scan": 26921074,
                      "filtering_effect": [
                      ],
                      "final_filtering_effect": 0.149119,
                      "access_type": "scan",
                      "resulting_rows": 4.01444e+06,
                      "cost": 2.82217e+06,
                      "chosen": true
                    }
                  ]
                },
                "condition_filtering_pct": 100,
                "rows_for_plan": 4.01444e+06,
                "cost_for_plan": 2.82217e+06,
                "chosen": true
              }
            ]
          },
          {
            "attaching_conditions_to_tables": {
              "original_condition": "((`orders`.`status` = 0) and (`orders`.`created_at` >= TIMESTAMP'2025-06-01 00:00:00'))",
              "attached_conditions_computation": [
                {
                  "table": "`orders`",
                  "rechecking_index_usage": {
                    "recheck_reason": "low_limit",
                    "limit": 20,
                    "row_estimate": 4.01444e+06,
                    "range_analysis": {
                      "table_scan": {
                        "rows": 26921074,
                        "cost": 2.93157e+07
                      },
                      "potential_range_indexes": [
                        {
                          "index": "PRIMARY",
                          "usable": false,
                          "cause": "not_applicable"
                        },
                        {
                          "index": "idx_user_created",
                          "usable": false,
                          "cause": "not_applicable"
                        },
                        {
                          "index": "idx_status_created",
                          "usable": false,
                          "cause": "not_applicable"
                        },
                        {
                          "index": "idx_created",
                          "usable": true,
                          "key_parts": [
                            "created_at",
                            "id"
                          ]
                        },
                        {
                          "index": "idx_amount",
                          "usable": false,
                          "cause": "not_applicable"
                        }
                      ],
                      "setup_range_conditions": [
                      ],
                      "group_index_skip_scan": {
                        "chosen": false,
                        "cause": "cannot_do_reverse_ordering"
                      },
                      "skip_scan_range": {
                        "chosen": false,
                        "cause": "cannot_do_reverse_ordering"
                      },
                      "analyzing_range_alternatives": {
                        "range_scan_alternatives": [
                          {
                            "index": "idx_created",
                            "ranges": [
                              "'2025-06-01 00:00:00' <= created_at"
                            ],
                            "index_dives_for_eq_ranges": true,
                            "rowid_ordered": false,
                            "using_mrr": false,
                            "index_only": false,
                            "in_memory": 0,
                            "rows": 5870978,
                            "cost": 6.39321e+06,
                            "chosen": true
                          }
                        ]
                      },
                      "chosen_range_access_summary": {
                        "range_access_plan": {
                          "type": "range_scan",
                          "index": "idx_created",
                          "rows": 5.87098e+06,
                          "ranges": [
                            "'2025-06-01 00:00:00' <= created_at"
                          ]
                        },
                        "rows_for_plan": 5.87098e+06,
                        "cost_for_plan": 6.39321e+06,
                        "chosen": true
                      }
                    }
                  }
                }
              ],
              "attached_conditions_summary": [
                {
                  "table": "`orders`",
                  "attached": "((`orders`.`status` = 0) and (`orders`.`created_at` >= TIMESTAMP'2025-06-01 00:00:00'))"
                }
              ]
            }
          },
          {
            "optimizing_distinct_group_by_order_by": {
              "simplifying_order_by": {
                "original_clause": "`orders`.`created_at` desc",
                "items": [
                  {
                    "item": "`orders`.`created_at`"
                  }
                ],
                "resulting_clause_is_simple": true,
                "resulting_clause": "`orders`.`created_at` desc"
              }
            }
          },
          {
            "reconsidering_access_paths_for_index_ordering": {
              "clause": "ORDER BY",
              "steps": [
              ],
              "index_order_summary": {
                "table": "`orders`",
                "index_provides_order": true,
                "order_direction": "desc",
                "index": "idx_created",
                "plan_changed": false
              }
            }
          },
          {
            "finalizing_table_conditions": [
              {
                "table": "`orders`",
                "original_table_condition": "((`orders`.`status` = 0) and (`orders`.`created_at` >= TIMESTAMP'2025-06-01 00:00:00'))",
                "final_table_condition   ": "((`orders`.`status` = 0) and (`orders`.`created_at` >= TIMESTAMP'2025-06-01 00:00:00'))"
              }
            ]
          },
          {
            "refine_plan": [
              {
                "table": "`orders`",
                "pushed_index_condition": "(`orders`.`created_at` >= TIMESTAMP'2025-06-01 00:00:00')",
                "table_condition_attached": "(`orders`.`status` = 0)"
              }
            ]
          },
          {
            "considering_tmp_tables": [
            ]
          }
        ]
      }
    }
  ]
}
```

`TRACE` 是一个长 JSON，重点看 `rows_estimation` 的 `potential_range_indexes`、`analyzing_range_alternatives`，以及 `considered_access_paths` 里的 `chosen/cause`。它能解释“为什么两条都可能的索引，最后选了这条”。


### 3.3 索引 vs 全表：同一查询差 7000 倍
**走二级索引：**
```sql
EXPLAIN ANALYZE
SELECT * FROM orders
WHERE user_id = 12345
ORDER BY created_at DESC
LIMIT 20;
```

```text
-> Limit: 20 row(s)
   (actual time=2.83..6.15 rows=10 loops=1)
    -> Index lookup on orders using idx_user_created (user_id = 12345) (reverse)
       (actual time=2.83..6.14 rows=10 loops=1)
```

服务端约 **6ms**，返回 10 行。


**强制不走二级索引：**
```sql
EXPLAIN ANALYZE
SELECT * FROM orders
IGNORE INDEX (idx_user_created, idx_created)
WHERE user_id = 12345
ORDER BY id
LIMIT 20;
```

```text
-> Limit: 20 row(s)
   (cost=208311 rows=2) (actual time=4582..44409 rows=10 loops=1)
    -> Filter: (orders.user_id = 12345)
       (cost=208311 rows=2) (actual time=4582..44409 rows=10 loops=1)
        -> Index scan on orders using PRIMARY
           (cost=208311 rows=20) (actual time=0.684..43927 rows=10e+6 loops=1)
```

服务端约 **44.4 秒**，**扫描 1000 万行，才找到 10 行**。

| 方案                 | 服务端耗时 |       扫描行数 | 返回行数 |
| ------------------ | ----: | ---------: | ---: |
| `idx_user_created` |   6ms |         10 |   10 |
| 全表/全索引扫描           | 44.4s | 10,000,000 |   10 |

**7000 倍差距**。原因不是“索引很神奇”，而是全表扫描要读 1000 万行，索引只读 10 条。

### 3.4 覆盖索引：`SELECT *` 与 `SELECT 列` 的差距
```sql
EXPLAIN ANALYZE
SELECT *
FROM orders
WHERE user_id = 12345
ORDER BY created_at DESC
LIMIT 20;
```

```text
-> Limit: 20 row(s)
   (actual time=2.83..6.15 rows=10 loops=1)
    -> Index lookup on orders using idx_user_created (user_id = 12345) (reverse)
       (actual time=2.83..6.14 rows=10 loops=1)
```

```sql
EXPLAIN ANALYZE
SELECT id, user_id, created_at
FROM orders
WHERE user_id = 12345
ORDER BY created_at DESC
LIMIT 20;
```

```text
-> Limit: 20 row(s)
   (actual time=0.0161..0.0224 rows=10 loops=1)
    -> Covering index lookup on orders using idx_user_created (user_id = 12345) (reverse)
       (actual time=0.0152..0.0207 rows=10 loops=1)
```
若以`FORMAT=TRADITIONAL`输出的表格中，Extra列会有值`Using index`, 含义可以认为是走了覆盖索引。

**结果分析**：
- **Covering index** 可以直接从二级索引中获取查询所需的所有字段。

同样的 `WHERE`/`ORDER BY`：

| 投影                             | 执行方式     |   服务端耗时 |
| ------------------------------ | -------- | ------: |
| `SELECT *`                     | 索引 + 回表  |  6.15ms |
| `SELECT id,user_id,created_at` | 覆盖索引，不回表 | 0.022ms |

