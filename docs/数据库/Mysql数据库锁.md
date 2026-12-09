# Mysql数据库锁
> 在实际的数据库系统中，每时每刻都在发生锁定，当某个用户在修改一部分数据时，MySQL会通过锁定防止其他用户读取同一数据。
在处理并发读或者写时，通过实现一个由两种类型的锁组成的锁系统来解决问题。两种锁通常被称为共
享锁(shared lock)和排他锁(exclusive lock)，也叫读锁(read lock)和写锁(write lock)。
读锁是共享的，是互相不阻塞的。多个客户端在同一时刻可以同时读取同一个资源，而不互相干扰。写
锁则是排他的，也就是说一个写锁会阻塞其他的写锁和读锁，这是出于安全策略的考虑，只有这样才能
确保在给定的时间里，只有一个用户能执行写入，并防止其他用户读取正在写入的同一资源。

![update语句锁流程](../picture/数据库/update语句锁流程.png)

## 一、锁分类
**按照锁粒度分：**
- 全局锁：锁整Database，由MySQL的SQL layer层实现
- 表级锁：锁某Table，由MySQL的SQL layer层实现
  - 表读锁（Table Read Lock）
  - 表写锁（Table Write Lock）
  - 元数据锁（meta data lock，MDL)
  - 自增锁 (AUTO-INC Locks)
    - AUTO-INC锁是一种特殊的表级锁，发生涉及AUTO_INCREMENT列的事务性插入操作时产生。
- 行级锁：锁某Row的索引，也可锁定行索引之间的间隙，由存储引擎实现【InnoDB】

**按锁功能分：**
- **共享锁Shared Locks（S锁，也叫读锁）：** 为了方便理解，下文我们全部使用读锁来称呼
  - 加了读锁的记录，允许其他事务再加读锁
  - 加锁方式：select…lock in share mode
- **排他锁Exclusive Locks（X锁，也叫写锁）：** 为了方便理解，下文我们全部使用写锁来称呼
  - 加了写锁的记录，不允许其他事务再加读锁或者写锁
  - 加锁方式：select…for update


## 二、Mysql的行级锁
> InnoDB 的行级锁并不是直接对数据行加锁，而是通过对索引记录加锁实现的。
> 在执行加锁读、UPDATE、DELETE 等操作时，InnoDB 根据实际扫描的索引记录确定加锁范围。
> 如果使用唯一索引进行唯一等值查询，通常只需要锁定对应的索引记录；如果使用非唯一索引或范围查询，则可能使用 Next-Key Lock，防止其他事务在相关间隙中插入数据。
> 如果没有合适的索引，导致全表扫描，则可能锁定大量记录，严重影响并发性能。

**InnoDB的行级锁，按照锁定范围来说，分为四种：**
- 记录锁（Record Locks）：锁定索引中一条记录。
- 间隙锁（Gap Locks）：要么锁住索引记录中间的值，要么锁住第一个索引记录前面的值或者最后一个索引记录后面的值。
- 临键锁（Next-Key Locks）：是索引记录上的记录锁和在索引记录之前的间隙锁的组合（间隙锁+记录锁）。
- 插入意向锁(Insert Intention Locks)：做insert操作时添加的对记录id的锁。

**InnoDB的行级锁，按照功能来说，分为两种：**
- **读锁：** 允许一个事务去读一行，阻止其他事务更新目标行数据。同时阻止其他事务加写锁，但不阻止其他事务加读锁。
- **写锁：** 允许获得排他锁的事务更新数据，阻止其他事务获取或修改数据。同时阻止其他事务加读锁和写锁。


## 三、Mysql锁实验
### 3.1 实验准备
```sql
DROP DATABASE IF EXISTS lock_lab;
CREATE DATABASE lock_lab
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

USE lock_lab;

CREATE TABLE digits (d TINYINT NOT NULL PRIMARY KEY) ENGINE = InnoDB;
INSERT INTO digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9);

-- 主实验表：id 主键，owner 非唯一二级索引，status 低基数索引
CREATE TABLE account (
  id      INT PRIMARY KEY,
  owner   VARCHAR(16) NOT NULL,
  balance INT NOT NULL,
  status  TINYINT NOT NULL,
  KEY idx_owner (owner),
  KEY idx_status (status)
) ENGINE = InnoDB;

INSERT INTO account VALUES
  (1, 'alice', 1000, 0),
  (2, 'bob',   1000, 0),
  (3, 'carol', 1000, 1),
  (4, 'dave',  1000, 1),
  (5, 'eve',   1000, 0),
  (6, 'frank', 1000, 1);

-- 间隙实验：v 上有普通索引
CREATE TABLE t_gap (
  id INT PRIMARY KEY,
  v  INT NOT NULL,
  KEY idx_v (v)
) ENGINE = InnoDB;

INSERT INTO t_gap VALUES (1,10),(2,20),(3,30),(4,40),(5,50);

-- 唯一索引实验
CREATE TABLE t_uk (
  id INT PRIMARY KEY,
  uk VARCHAR(16) NOT NULL,
  v  INT NOT NULL,
  UNIQUE KEY uk_uk (uk)
) ENGINE = InnoDB;

INSERT INTO t_uk VALUES (1,'a',10),(2,'b',20),(3,'c',30);

-- 无索引扫描实验：k 上故意不建索引
CREATE TABLE t_scan (
  id INT PRIMARY KEY,
  k  INT NOT NULL,
  v  INT NOT NULL
) ENGINE = InnoDB;

INSERT INTO t_scan
SELECT n, n, 0
FROM (
  SELECT a.d + b.d*10 + c.d*100 + 1 AS n
  FROM digits a
  CROSS JOIN digits b
  CROSS JOIN digits c
) x
WHERE n <= 1000;

-- 死锁实验
CREATE TABLE t_dl (
  id INT PRIMARY KEY,
  v  INT NOT NULL
) ENGINE = InnoDB;
INSERT INTO t_dl VALUES (1,0),(2,0);

-- MDL 实验
CREATE TABLE t_mdl (
  id INT PRIMARY KEY,
  v  INT NOT NULL
) ENGINE = InnoDB;
INSERT INTO t_mdl VALUES (1,1);

ANALYZE TABLE account, t_gap, t_uk, t_scan, t_dl, t_mdl;
```
确认数据：
```sql
SELECT * FROM account ORDER BY id;
SELECT * FROM t_gap ORDER BY v;
SELECT * FROM t_uk ORDER BY uk;
SELECT COUNT(*) AS scan_rows FROM t_scan;
```
```text
+----+-------+---------+--------+
| id | owner | balance | status |
+----+-------+---------+--------+
|  1 | alice |    1000 |      0 |
|  2 | bob   |    1000 |      0 |
|  3 | carol |    1000 |      1 |
|  4 | dave  |    1000 |      1 |
|  5 | eve   |    1000 |      0 |
|  6 | frank |    1000 |      1 |
+----+-------+---------+--------+

+----+----+
| id | v  |
+----+----+
|  1 | 10 |
|  2 | 20 |
|  3 | 30 |
|  4 | 40 |
|  5 | 50 |
+----+----+

+----+----+----+
| id | uk | v  |
+----+----+----+
|  1 | a  | 10 |
|  2 | b  | 20 |
|  3 | c  | 30 |
+----+----+----+

scan_rows = 1000
```
每个实验前可以重置一次，保证重复执行时结果稳定：
```sql
UPDATE account SET balance = 1000;
UPDATE t_scan SET v = 0;
UPDATE t_dl SET v = 0;
DELETE FROM t_gap WHERE id >= 10;
DELETE FROM t_uk WHERE id >= 4;
```

### 3.2 观察工具
> performance_schema 是 MySQL 的性能监控数据库，内部包含多个用于观察 MySQL 运行状态的表。

#### 3.2.1 `performance_schema.data_locks`
> 表data_locks:查看当前持有或请求中的数据锁

每条记录表示“某个事务在某个对象上持有一个锁”。
```sql
SELECT t.PROCESSLIST_ID AS conn_id,
       dl.INDEX_NAME,
       dl.LOCK_TYPE,
       dl.LOCK_MODE,
       dl.LOCK_STATUS,
       dl.LOCK_DATA
FROM performance_schema.data_locks dl
JOIN performance_schema.threads t ON t.THREAD_ID = dl.THREAD_ID
WHERE dl.OBJECT_SCHEMA = 'lock_lab'
  AND dl.OBJECT_NAME = 'account'
ORDER BY conn_id, dl.INDEX_NAME, dl.LOCK_DATA;
```
几个字段的含义：

| 字段 | 含义 |
|---|---|
| `LOCK_TYPE` | `TABLE`（表级意向锁）或 `RECORD`（索引记录/间隙锁） |
| `LOCK_MODE` | `IS`、`IX`、`X`、`X,REC_NOT_GAP`、`X,GAP`、`S,REC_NOT_GAP` 等 |
| `LOCK_STATUS` | `GRANTED`（已持有）或 `WAITING`（等待中） |
| `INDEX_NAME` | 锁在哪个索引上；`NULL` 表示表级 |
| `LOCK_DATA` | 索引键值；二级索引通常显示“键值 + 主键”，上界显示 `supremum pseudo-record` |
| `THREAD_ID` | `performance_schema` 的线程 ID，不等于连接 ID；用 `performance_schema.threads.PROCESSLIST_ID` 关联 |


#### 3.2.2 `data_lock_waits`：谁在等谁
> 表data_lock_waits：事务之间的锁等待关系
```sql
SELECT wt.PROCESSLIST_ID AS waiting_conn,
       bt.PROCESSLIST_ID AS blocking_conn
FROM performance_schema.data_lock_waits w
JOIN performance_schema.threads wt ON wt.THREAD_ID = w.REQUESTING_THREAD_ID
JOIN performance_schema.threads bt ON bt.THREAD_ID = w.BLOCKING_THREAD_ID;
```

### 3.3 实验一：同一行更新、X锁等待

**会话 A：先锁住 id=1**

```sql
-- 会话 A
BEGIN;
UPDATE account
SET balance = balance - 100
WHERE id = 1;
-- 不要提交，保持事务
```

** 会话 B：更新同一行，阻塞**

```sql
-- 会话 B
BEGIN;
UPDATE account
SET balance = balance + 100
WHERE id = 1;
-- 这里会一直等到 A 提交或回滚
```
**会话 C：观察锁与等待**

```sql
-- 会话 C
SELECT t.PROCESSLIST_ID AS conn_id,
       dl.INDEX_NAME, dl.LOCK_TYPE, dl.LOCK_MODE,
       dl.LOCK_STATUS, dl.LOCK_DATA
FROM performance_schema.data_locks dl
JOIN performance_schema.threads t ON t.THREAD_ID = dl.THREAD_ID
WHERE dl.OBJECT_SCHEMA = 'lock_lab'
  AND dl.OBJECT_NAME = 'account'
ORDER BY conn_id, dl.INDEX_NAME, dl.LOCK_DATA;

SELECT wt.PROCESSLIST_ID AS waiting_conn,
       bt.PROCESSLIST_ID AS blocking_conn
FROM performance_schema.data_lock_waits w
JOIN performance_schema.threads wt ON wt.THREAD_ID = w.REQUESTING_THREAD_ID
JOIN performance_schema.threads bt ON bt.THREAD_ID = w.BLOCKING_THREAD_ID;

SELECT trx_state, trx_mysql_thread_id AS conn_id,
       trx_isolation_level, trx_query
FROM information_schema.INNODB_TRX
ORDER BY trx_started;
```
真实输出：

```text
+---------+------------+--------+----------------+----------+-------+
| conn_id | INDEX_NAME | LOCK_TYPE | LOCK_MODE   | LOCK_STATUS | LOCK_DATA |
+---------+------------+--------+----------------+----------+-------+
|    1115 | NULL       | TABLE  | IX             | GRANTED  | NULL  |
|    1115 | PRIMARY    | RECORD | X,REC_NOT_GAP  | GRANTED  | 1     |
|    1116 | NULL       | TABLE  | IX             | GRANTED  | NULL  |
|    1116 | PRIMARY    | RECORD | X,REC_NOT_GAP  | WAITING  | 1     |
+---------+------------+--------+----------------+----------+-------+

waiting_conn | blocking_conn
-------------+--------------
        1116 | 1115

+----------+--------+-----------------+----------------------------------------------+
| trx_state | conn_id | isolation_level | trx_query                                    |
+----------+--------+-----------------+----------------------------------------------+
| LOCK WAIT | 1116   | REPEATABLE READ | UPDATE account SET balance = balance + 100 ...|
| RUNNING   | 1115   | REPEATABLE READ | NULL                                         |
+----------+--------+-----------------+----------------------------------------------+
```

- 两个事务都对 `account` 加了表级 `IX`，表示“当前事务打算对表中的某些记录加排他锁”；`IX` 之间互相兼容，所以不是表锁冲突。
- 真正的冲突在 `PRIMARY` 的记录 `1` 上：A 持有 `X,REC_NOT_GAP`，B 的同一记录请求处于 `WAITING`。
- `X,REC_NOT_GAP` 表示**只锁记录，不锁间隙**：这是唯一索引等值命中时常见的形态。
- 会话 A 执行 `COMMIT` 后，B 立即获得锁并继续；锁的生命周期是事务，不是语句。
- LOCK_DATA表示的是锁住的索引值

```sql
-- 会话 A
COMMIT;
-- 会话 B 此时不再阻塞，随后提交
COMMIT;
```

### 3.4 实验二：不同行不冲突
```sql
-- 会话 A
BEGIN;
UPDATE account SET balance = balance - 100 WHERE id = 1;

-- 会话 B
BEGIN;
UPDATE account SET balance = balance + 100 WHERE id = 2;
```

B 不需要等待，直接完成。观察锁：

```sql
-- 会话 C
SELECT t.PROCESSLIST_ID AS conn_id,
       dl.INDEX_NAME, dl.LOCK_MODE, dl.LOCK_STATUS, dl.LOCK_DATA
FROM performance_schema.data_locks dl
JOIN performance_schema.threads t ON t.THREAD_ID = dl.THREAD_ID
WHERE dl.OBJECT_SCHEMA = 'lock_lab'
  AND dl.OBJECT_NAME = 'account'
ORDER BY conn_id, dl.LOCK_DATA;
```

```text
conn_id | INDEX_NAME | LOCK_MODE      | LOCK_STATUS | LOCK_DATA
--------+------------+----------------+-------------+----------
   1117 | PRIMARY    | X,REC_NOT_GAP  | GRANTED     | 1
   1118 | PRIMARY    | X,REC_NOT_GAP  | GRANTED     | 2
```

`data_lock_waits` 为空。行锁的粒度是索引记录：锁住 `id=1` 不会阻塞 `id=2`，这正是 InnoDB 并发能力的基础。

```sql
COMMIT;  -- A
COMMIT;  -- B
```

### 3.5 实验三：二级索引更新，锁的不止一条索引
**按`owner`更新：**
```sql
-- 会话 A
BEGIN;
UPDATE account
SET balance = balance + 1
WHERE owner = 'alice';
```

观察锁：

```sql
-- 会话 C
SELECT t.PROCESSLIST_ID AS conn_id,
       dl.INDEX_NAME, dl.LOCK_TYPE, dl.LOCK_MODE,
       dl.LOCK_STATUS, dl.LOCK_DATA
FROM performance_schema.data_locks dl
JOIN performance_schema.threads t ON t.THREAD_ID = dl.THREAD_ID
WHERE dl.OBJECT_SCHEMA = 'lock_lab'
  AND dl.OBJECT_NAME = 'account'
ORDER BY conn_id, dl.INDEX_NAME, dl.LOCK_DATA;
```
```text
+---------+------------+--------+----------------+----------+----------------+
| conn_id | INDEX_NAME | LOCK_TYPE | LOCK_MODE   | LOCK_STATUS | LOCK_DATA      |
+---------+------------+--------+----------------+----------+----------------+
|    1119 | NULL       | TABLE  | IX             | GRANTED  | NULL           |
|    1119 | idx_owner  | RECORD | X              | GRANTED  | 'alice', 1     |
|    1119 | idx_owner  | RECORD | X,GAP          | GRANTED  | 'bob', 2       |
|    1119 | PRIMARY    | RECORD | X,REC_NOT_GAP  | GRANTED  | 1              |
+---------+------------+--------+----------------+----------+----------------+
```
> `LOCK_DATA` 对二级索引显示“二级键 + 主键”，所以看到的是 `'alice', 1`

**逐行分析：**
- 1、`TABLE | IX | GRANTED`， 事务准备修改表中的记录，因此获得 IX 锁。
- 2、alice 对应的二级索引记录锁，`idx_owner | X | GRANTED | 'alice', 1`
  - X 表示 Next-Key Lock,也就是说：
    - 对 ('alice', 1) 这条索引记录加 X 记录锁
    - 对该记录之前的间隙加 Gap Lock
- 3、bob 对应的间隙锁，`idx_owner | X,GAP | GRANTED | 'bob', 2`
  - 不允许其他事务在这个间隙中插入记录——这个间隙是`(alice,bob)`, 因为X本身具有记录锁的含义，所以我没用`[`
  - 不代表 bob 这条记录本身被 X 锁锁定
- 4、alice 对应的聚簇索引记录锁
  - UPDATE 不仅要修改二级索引中的相关记录，还要修改聚簇索引中对应的完整数据行。

**问题分析：**
- 为什么(bob,2)要被加间隙锁？
  - ('bob', 2) 是 alice 之后的第一条不匹配索引记录。需要保证其他owner=alice也要被锁住
- 为什么锁了`idx_owner`还要锁`PRIMARY`?
  - `idx_owner` 是**非唯一**二级索引，`WHERE owner='alice'` 得到的是索引记录 `('alice', 1)`；InnoDB 对**非唯一索引的等值更新通常使用 next-key 锁（记录 + 前面的间隙）**，并在后面记录 `('bob', 2)` 上加一个 `X,GAP`，阻止其他事务往 `alice` 与 `bob` 之间插入。
  - 更新还需要修改聚簇索引上的整行，所以 `PRIMARY id=1` 上也有 `X,REC_NOT_GAP`。

### 3.6 实验四：没有索引，扫多少行就锁多少行
**先看下执行计划：**
`t_scan` 的 `k` 上没有索引：

```sql
EXPLAIN FORMAT=TRADITIONAL
UPDATE t_scan SET v = v + 1 WHERE k = 1;
```

```text
+----+-------------+--------+-------+---------------+---------+---------+------+------+----------+-------------+
| id | select_type | table  | type  | possible_keys | key     | key_len | ref  | rows | filtered | Extra       |
+----+-------------+--------+-------+---------------+---------+---------+------+------+----------+-------------+
|  1 | UPDATE      | t_scan | index | NULL          | PRIMARY | 4       | NULL | 1000 |   100.00 | Using where |
+----+-------------+--------+-------+---------------+---------+---------+------+------+----------+-------------+
```

`type=index`、`key=PRIMARY`：沿着聚簇索引全扫 1000 行。InnoDB 在 RR 下会把扫描到的记录都锁住。

**RR下，扫多少行就锁多少行**
```sql
-- 会话 A
BEGIN;
UPDATE t_scan SET v = v + 1 WHERE k = 1;

-- 会话 C
SELECT COUNT(*) AS locks
FROM performance_schema.data_locks
WHERE OBJECT_SCHEMA = 'lock_lab'
  AND OBJECT_NAME = 't_scan';

SELECT LOCK_TYPE, LOCK_MODE, COUNT(*) AS cnt
FROM performance_schema.data_locks
WHERE OBJECT_SCHEMA = 'lock_lab'
  AND OBJECT_NAME = 't_scan'
GROUP BY LOCK_TYPE, LOCK_MODE;
```
输出结果：
```text
locks = 1005

+-----------+-----------+-----+
| LOCK_TYPE | LOCK_MODE | cnt |
+-----------+-----------+-----+
| TABLE     | IX        |   1 |
| RECORD    | X         | 1004|
+-----------+-----------+-----+
```
> X 通常表示 Next-Key Lock（记录锁 + 间隙锁）。

1004 个 RECORD 锁包含 1000 条记录以及 `supremum pseudo-record` 等边界锁。此时另一个会话更新 `k=2`：

```sql
-- 会话 B
BEGIN;
UPDATE t_scan SET v = v + 1 WHERE k = 2;
-- 阻塞，直到 A 提交
```

实测 B 等待约 1.1 秒；`data_lock_waits` 显示 B 等待 A。

```sql
-- 会话 A
COMMIT;
-- 会话 B 的 UPDATE 完成后，回滚它，避免继续持有 k=2 的锁
ROLLBACK;
```

**结论**
- RR： UPDATE 扫描记录时获取锁，对于不满足 WHERE 条件的记录，通常也保留锁直到事务结束。
- RC： UPDATE 扫描记录时，对于不满足 WHERE 条件的记录，在条件判断完成后释放锁，只保留需要更新的记录锁。（实验未涉及，但作为对比结论放这里）
  - RC为什么可以根据WHERE条件判断完之后就可以释放锁？
    - Semi-consistent Read（半一致性读）。(Transaction Isolation Levels)[https://dev.mysql.com/doc/refman/26.10/en/innodb-transaction-isolation-levels.html?utm_source=chatgpt.com]
- **“更新一行却锁了全表”通常不是锁升级，而是没有命中索引。** InnoDB 不存在把行锁升级成表锁的机制；它只是把你扫描过的每一行都锁住了。解决办法不是 `LOCK TABLES` 或调隔离级别，而是让 `WHERE` 命中索引



### 3.7 实验五：RR 的 next-key lock 与 RC 的记录锁
`t_gap` 中有 `v = 10,20,30,40,50` 五行。执行范围锁定：

```sql
-- 会话 A（RR，默认）
BEGIN;
SELECT *
FROM t_gap
WHERE v BETWEEN 15 AND 25
FOR UPDATE;
```
观察锁：
```sql
-- 会话 C
SELECT INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
WHERE OBJECT_SCHEMA = 'lock_lab'
  AND OBJECT_NAME = 't_gap'
ORDER BY INDEX_NAME, LOCK_DATA;
```

```text
+------------+--------+----------------+----------+---------+
| INDEX_NAME | LOCK_TYPE | LOCK_MODE   | LOCK_STATUS | LOCK_DATA |
+------------+--------+----------------+----------+---------+
| idx_v      | RECORD | X              | GRANTED  | 20, 2   |
| idx_v      | RECORD | X              | GRANTED  | 30, 3   |
| PRIMARY    | RECORD | X,REC_NOT_GAP  | GRANTED  | 2       |
| PRIMARY    | RECORD | X,REC_NOT_GAP  | GRANTED  | 3       |
+------------+--------+----------------+----------+---------+
```
`idx_v` 上的 `X` 是 **next-key lock**：它锁住记录 `20,2`，并且包含它前面的间隙；`30,3` 上的 `X` 锁住 `(20,30]` 这一段，所以 25 落在其中。

**结论：** 
- RR 的 next-key lock 防的是“幻读”——如果你锁了 `15..25`，另一个事务插入 25 又提交，你再次范围查询会看到新行。
- RC 不锁间隙，所以并发插入不会被阻塞，但同一事务内两次范围查询可能看到不同结果。

#### 3.7.1 实验五-1：插入意向锁
插入意向锁（Insert Intention Lock）是 `INSERT` 在真正写入前，对目标间隙申请的**意向 gap 锁**；`LOCK_MODE` 里会带 `INSERT_INTENTION`。它不是表锁，也不是普通的记录锁。它值得单独做实验，因为“插入被看不见的锁挡住”和“两个 INSERT 为什么不互相阻塞”都绕不开它。

复现：会话 A 先用 `SELECT ... FOR UPDATE` 锁住 `v BETWEEN 15 AND 25` 的 next-key；会话 B 插入 `v=25`：

```sql
-- 会话 A
BEGIN;
SELECT * FROM t_gap WHERE v BETWEEN 15 AND 25 FOR UPDATE;

-- 会话 B
BEGIN;
INSERT INTO t_gap VALUES (10, 25);
-- 阻塞
```

会话 C 观察：

```sql
SELECT t.PROCESSLIST_ID AS conn_id,
       dl.INDEX_NAME, dl.LOCK_TYPE, dl.LOCK_MODE,
       dl.LOCK_STATUS, dl.LOCK_DATA
FROM performance_schema.data_locks dl
JOIN performance_schema.threads t ON t.THREAD_ID = dl.THREAD_ID
WHERE dl.OBJECT_SCHEMA = 'lock_lab'
  AND dl.OBJECT_NAME = 't_gap'
ORDER BY conn_id, dl.INDEX_NAME, dl.LOCK_DATA;
```
输出结果：

```text
+---------+------------+--------+--------------------------+----------+---------+
| conn_id | INDEX_NAME | LOCK_TYPE | LOCK_MODE             | LOCK_STATUS | LOCK_DATA |
+---------+------------+--------+--------------------------+----------+---------+
|    1381 | idx_v      | RECORD | X                        | GRANTED  | 20, 2   |
|    1381 | idx_v      | RECORD | X                        | GRANTED  | 30, 3   |
|    1381 | PRIMARY    | RECORD | X,REC_NOT_GAP            | GRANTED  | 2       |
|    1381 | PRIMARY    | RECORD | X,REC_NOT_GAP            | GRANTED  | 3       |
|    1382 | idx_v      | RECORD | X,GAP,INSERT_INTENTION   | WAITING  | 30, 3   |
+---------+------------+--------+--------------------------+----------+---------+
```

`data_lock_waits` 显示 `1382 -> 1381`。这里的 `X,GAP,INSERT_INTENTION` 就是插入意向锁：B 要往 `(20,30]` 这个间隙里插入 25，先申请插入意向锁；A 的 next-key 锁住了这个间隙，两者冲突，所以 B 等待。

`LOCK_DATA='30, 3'` 是间隙的右边界记录（`v=30, id=3`），不是 B 要插入的 `25`。A 提交后，B 的插入完成。

**冲突总结：**

| 场景 | 是否冲突 |
|---|---|
| `INSERT` 落在另一个事务 next-key/gap 锁住的间隙 | 冲突，插入意向锁等待 |
| 两个事务向同一间隙插入不同的值 | 通常不冲突 |
| 插入的值与唯一索引已有值重复 | 走唯一性检查，可能等待 |
| 另一个事务只持有某条记录的 record lock | 插入到**不同**记录/间隙通常不冲突 |


### 3.8 实验六：唯一索引等值命中 vs 未命中
**命中已有唯一键————只锁记录**

```sql
-- 会话 A
BEGIN;
SELECT * FROM t_uk WHERE uk = 'b' FOR UPDATE;
```

```sql
-- 会话 C
SELECT INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
WHERE OBJECT_SCHEMA = 'lock_lab'
  AND OBJECT_NAME = 't_uk'
ORDER BY INDEX_NAME, LOCK_DATA;
```

输出结果：
```text
+------------+--------+----------------+----------+---------+
| INDEX_NAME | LOCK_TYPE | LOCK_MODE   | LOCK_STATUS | LOCK_DATA |
+------------+--------+----------------+----------+---------+
| PRIMARY    | RECORD | X,REC_NOT_GAP  | GRANTED  | 2       |
| uk_uk      | RECORD | X,REC_NOT_GAP  | GRANTED  | 'b', 2  |
+------------+--------+----------------+----------+---------+
```

**未命中唯一键————RR锁间隙**
```sql
-- 会话 A（RR）
BEGIN;
SELECT * FROM t_uk WHERE uk = 'b1' FOR UPDATE;
```

```sql
-- 会话 C
SELECT INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
WHERE OBJECT_SCHEMA = 'lock_lab'
  AND OBJECT_NAME = 't_uk'
ORDER BY INDEX_NAME, LOCK_DATA;
```
输出结果：
```text
+------------+--------+----------------+----------+---------+
| INDEX_NAME | LOCK_TYPE | LOCK_MODE   | LOCK_STATUS | LOCK_DATA |
+------------+--------+----------------+----------+---------+
| uk_uk      | RECORD | X,GAP          | GRANTED  | 'c', 3  |
+------------+--------+----------------+----------+---------+
```

`uk='b1'` 不存在，InnoDB 锁住了 `'b'` 与 `'c'` 之间的间隙（`LOCK_DATA='c',3` 表示间隙的下一个记录）。此时：

```sql
-- 会话 B
BEGIN;
INSERT INTO t_uk VALUES (5, 'b1', 40);
-- RR 下阻塞
```

```sql
-- 会话 A
COMMIT;       -- 释放 'b' 与 'c' 之间的间隙

-- 会话 B
ROLLBACK;     -- 插入完成后回滚，恢复 t_uk
```

**结论：**
- 唯一索引等值**命中**：record lock 即可，不需要 gap。
- 唯一索引等值**未命中**：RR 下锁住“可能插入这个键”的间隙，防止幻读；RC 下不锁。
- 非唯一索引等值：即使是等值，也通常是 next-key lock，因为同一个键可能有多条记录。


### 3.9 实验七：共享锁与排他锁
会话 A 和 B 都拿共享锁：

```sql
-- 会话 A
BEGIN;
SELECT * FROM account WHERE id = 1 FOR SHARE;

-- 会话 B
BEGIN;
SELECT * FROM account WHERE id = 1 FOR SHARE;
```

两者都成功。观察锁：

```text
conn 1118 | TABLE  | IS            | GRANTED | NULL
conn 1118 | RECORD | S,REC_NOT_GAP | GRANTED | 1
conn 1119 | TABLE  | IS            | GRANTED | NULL
conn 1119 | RECORD | S,REC_NOT_GAP | GRANTED | 1
```

会话 C 要拿排他锁：

```sql
-- 会话 C
BEGIN;
SELECT * FROM account WHERE id = 1 FOR UPDATE;
-- 阻塞
```

```text
conn 1120 | TABLE  | IX            | GRANTED | NULL
conn 1120 | RECORD | X,REC_NOT_GAP | WAITING | 1
```

`data_lock_waits`：

```text
waiting_conn | blocking_conn
-------------+--------------
        1120 | 1118
        1120 | 1119
```

C 同时被 A 和 B 两个共享锁阻塞。A、B 任意一个提交，C 仍要等另一个；两个都提交后，C 才能拿到 X 锁。

```sql
COMMIT;   -- 会话 A
COMMIT;   -- 会话 B
-- 会话 C 的 FOR UPDATE 此时返回
ROLLBACK; -- 会话 C
```

**结论**：
- `S` 与 `S` 兼容，`S` 与 `X` 冲突，`X` 与 `X` 冲突。
- `FOR SHARE` 适合“读的时候不希望别人改”的场景；
- 如果读完还要改，直接用 `FOR UPDATE`，避免 S 锁升级为 X 锁时产生额外的等待或死锁。


## 四、行锁总结
**记录锁**
记录锁（Record Locks）仅仅锁住索引记录的一行，在单条索引记录上加锁。记录锁锁住的永远是索引，而非记录本身，即使该表上没有任何显示索引，那么innodb会在后台创建一个隐藏的聚簇索引索
引，那么锁住的就是这个隐藏的聚簇索引索引。

**间隙锁**
- 间隙锁(Gap Locks)，仅仅锁住一个索引区间（开区间，不包括双端端点）
- 在索引记录之间的间隙中加锁，或者是在某一条索引记录之前或者之后加锁，并不包括该索引记录本身。
- 间隙锁可用于防止幻读，保证索引间隙不会被插入数据。
- 在可重复读（REPEATABLE READ）这个隔离级别下生效。

**临键锁** = 记录锁 + 间隙锁
- 记录锁 + 间隙锁
- 比如，非唯一索引值，因为会存在多值，所以会“记录+间隙”

![主键索引锁](../picture/数据库/主键索引锁.png)
![普通索引行锁划分](../picture/数据库/普通索引行锁划分.png)
