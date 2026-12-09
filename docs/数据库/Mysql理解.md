# Mysql理解

## 一、一条SQL的一生

### 1.1 MySQL Storage Engine Architecture

> 图源自：[Storage Engines](https://docs.oracle.com/cd/E19957-01/mysql-refman-5.5/storage-engines.html?utm_source=chatgpt.com)

![Mysql逻辑架构图](../picture/数据库/MysqlArchitecture.png)
这个逻辑架构图说明了Mysql的Sever层和存储引擎是分离的，图中相关元素的概念梳理：

| 层次      | 组成                             | 核心职责                |
| ------- | ------------------------------ | ------------------- |
| 客户端接入层  | Connectors                     | 提供客户端与 MySQL 的连接能力  |
| 连接管理层   | Connection Pool                | 连接管理、身份认证、线程管理、连接限制 |
| SQL 处理层 | SQL Interface、Parser、Optimizer | SQL 接收、解析、优化和执行相关处理 |
| 存储引擎层   | Pluggable Storage Engines      | 数据存储、索引管理、数据访问      |
| 持久化层    | File System、Files & Logs       | 文件存储、日志持久化          |

### 1.2 一条SELECT穿过的层

下图说明了一条SELECT所穿过的Mysql层
![穿过的层](../picture/数据库/01-server-layers.svg)

**客户端-连接层：**
以HikariCP连接池为例，在连接层面，应用层和Mysql的模型如下：
![应用层与Mysql连接模型](../picture/数据库/01-hikaricp-model.svg)
每个用户连接对应一个前台线程，连接的会话状态彼此独立。线程与连接一一绑定，会话变量、事务上下文天然隔离，实现简单直接；代价是连接数暴涨时线程数跟着暴涨（线程栈与调度开销），这是「连接池为什么必要」的数据库侧原因。
另外，应用侧的 HikariCP 这类池子只是把物理连接复用给多个应用线程。它改变的是"谁持有连接"，不改变"一条物理连接对应一个前台线程"。

**SQL处理层：**
一条查询在SQL层经过解析、优化、执行。

1.解析：SQL 文本先在 Server 层被解析成语法树，语法不合法就直接报错返回

```sql
SELEC 1;
```

输出结果：

```text
ERROR 1064 (42000) at line 1: You have an error in your SQL syntax; check the manual
that corresponds to your MySQL server version for the right syntax to use near 'SELEC 1' at line 1
```

2.优化：一条SQL执行的代价，要不要走索引，这是优化器要做的事情，实际不会执行，用`EXPLAIN`可以观测
先用以下脚本造数据：

```sql
-- 用法：mysql -h <host> -uroot -p < 02-setup.sql
CREATE DATABASE IF NOT EXISTS mysql_tutorial;
USE mysql_tutorial;

DROP TABLE IF EXISTS t_user;
CREATE TABLE t_user (
  id   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(32) NOT NULL,
  age  INT NOT NULL,
  city VARCHAR(32) NOT NULL,
  PRIMARY KEY (id),
  KEY idx_name (name),
  KEY idx_name_age (name, age)
) ENGINE = InnoDB;

-- 递归 CTE 造 10 万行；默认递归深度上限 1000，先调大会话级参数
SET SESSION cte_max_recursion_depth = 200000;
INSERT INTO t_user (name, age, city)
WITH RECURSIVE seq(n) AS (
  SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 100000
)
SELECT CONCAT('user', LPAD(n, 6, '0')),
       20 + (n % 40),
       ELT(1 + n % 4, 'Hangzhou', 'Shanghai', 'Beijing', 'Shenzhen')
FROM seq;

ANALYZE TABLE t_user;
```

执行`EXPLAIN FORMAT=TREE SELECT id FROM t_user WHERE name LIKE 'user05%'`
输出结果：

```text
-> Filter: (t_user.`name` like 'user05%')  (cost=3821 rows=18714)
    -> Covering index range scan on t_user using idx_name over ('user05' <= name <= 'user05????????????????????????????????????????????????????????????????????????????????????????????????????????')  (cost=3821 rows=18714)
```

rows:优化器估计要读多少行

cost:是评分
一个SQL好坏，可以看这两个数

**执行：**

**引擎层：**
`SHOW ENGINES`命令会展示Mysql所支持的存储引擎
![存储引擎分类](../picture/数据库/存储引擎.png)
Mysql唯一支持事务能力的引擎是InnoDB

## 二、InnoDB

### 2.1 InnoDB架构图

> 原图出处：[InnoDB 架构](https://dev.mysqlserver.cn/doc/refman/8.4/en/innodb-architecture.html?utm_source=chatgpt.com)

![InnoDB架构图](../picture/数据库/innoDB架构图.png)
这张架构图主要是围绕以下三个问题：

- **数据在内存中如何组织？** —— In-Memory Structures
- **数据在磁盘中如何存储？** —— On-Disk Structures
- **内存与磁盘之间如何协作？** —— I/O、日志和持久化机制

InnoDB并不是直接在磁盘上修改数据，而是尽可能先在内存中完成数据页的修改，再通过日志和后台刷盘机制保证数据的持久性。

### 2.2 内存结构

| 结构            | 管什么                | 一句话记忆        |
| ------------- | ------------------ | ------------ |
| Buffer Pool   | 缓存 16KB 数据页 / 索引页  | 数据的内存副本      |
| Change Buffer | 缓存对「不在池中的二级索引页」的变更 | 欠着的写，读页时合并   |
| AHI（自适应哈希）    | 按搜索模式给热点等值查找建哈希    | 是加速器，不存数据    |
| Log Buffer    | 暂存 redo 记录，提交时落盘   | 日志先写内存，别急着下盘 |

#### 2.2.1 缓冲池（Buffer Pool）

**核心作用：** 缓存磁盘中的数据页，减少磁盘 I/O。（因为磁盘访问的延迟远高于内存访问。如果每次查询都访问磁盘，数据库性能会受到很大限制。
Buffer Pool 主要解决的就是磁盘访问成本问题。）

特征：

1、**默认大小为128M**，Buffer Pool中数据以页为存储单位，其实现的数据结构是以页为单位的单链表
查看下BufferPool的大小：

![bufferPool](../picture/数据库/bufferpoolSize.png)
换算成MB：`134217728 / 1024 / 1024 = 128MB`

注：官方有说`On dedicated servers, up to 80% of physical memory is often assigned to the buffer pool.`,所以一般我们可以根据这个数值来进行Mysql调优（当然，需要综合考虑命中率和其他指标来调）

2、Buffer Pool使用LRU算法的变体来管理缓存页。
![缓冲池列表](../picture/数据库/缓冲池列表.png)
3、对于Buffer Pool中数据的查询，InnoDB直接读取返回。对于Buffer Pool中数据的修改，InnoDB直接在Buffer Pool中修改，并将修改写入redo log。

#### 2.2.2 修改缓冲（Change Buffer）

对二级索引页进行变更操作（INSERT/UPDATE/DELETE），但其不在BufferPool中时，变更操作记进Change Buffer中，等别的操作把该页读入池时再合并，省掉「为写而读盘」的随机 IO。

\*\*设计想法：\*\*写二级索引页不在内存中，朴素做法是先读页再改——磁盘的随机读；change buffer 把这次读推迟到「不得不读」的时刻合并，对写多读少、I/O 密集的负载收益最大。

**疑问：** 比如说一个表的name字段是二级索引字段，插入一条记录，理论上就要对一个对应的二级索引树进行变更，一开始变更操作会缓存在Change Buffer中，那越来越多呢？  Change Buffer的大小是多少，如果一直没有时机合并[A.16 MySQL 8.4 常见问题解答：InnoDB 更改缓冲区](https://dev.mysqld.com.cn/doc/refman/8.4/en/faqs-innodb-change-buffer.html?utm_source=chatgpt.com)

总结来看：

1、ChangeBuffer一般设置为 25，这里是相对于BufferPool的百分比

2、二级索引变更合并的时机有5:

- 当页面读入缓冲池时，在读取完成后、页面可用之前，缓冲的更改将合并。
- 更改缓冲区合并作为后台任务执行。innodb\_io\_capacity 参数设置 InnoDB 后台任务（例如从更改缓冲区合并数据）执行的 I/O 活动的上限。
- 崩溃恢复期间执行更改缓冲区合并。当索引页被读入缓冲池时，更改将从更改缓冲区（在系统表空间中）应用于辅助索引的叶页。
- 更改缓冲区是完全持久的，可以在系统崩溃中幸存。重新启动后，更改缓冲区合并操作将作为正常操作的一部分恢复。
- 可以使用 --innodb-fast-shutdown=0 在服务器缓慢关闭期间强制对更改缓冲区进行完全合并。

3、changeBuffer满了，对于后续的变更会直接进行随机I/O，这是一种兜底操作————固态存储的随机读取和顺序读取速度差不多

#### 2.2.3 自适应哈希（AHI）

InnoDB 观察 B+Tree 索引的访问模式，如果发现某些索引页被频繁访问，并且查询模式适合哈希查找（等值查询），就自动建立哈希索引，以减少后续查询的索引遍历成本。
![自适应Hash](../picture/数据库/自适应Hash.png)

#### 2.2.4 日志缓冲（Log Buffer）

InnoDB使用Log Buffer来缓冲日志文件的写入操作。内存写入加上日志文件顺序写的特点，使得InnoDB日志写入性能极高。对于任何修改操作，都将录入诸如redo log与undo log这样的日志文件中，因此日志文件的写入操作
非常频繁，却又十分零散。这些文件都存储在磁盘中，因此日志记录将引发大量的磁盘IO。Log Buffer将分散的写入操作放在内存中，通过定期批量写入磁盘的方式提高日志写入效率和减少磁盘IO。
![LogBuffer](../picture/数据库/LogBuffer.png)

### 2.3 磁盘文件

#### 2.3.1 表空间（Tablespace）

在磁盘中，InnoDB将所有数据都逻辑地存放在一个空间中，称为表空间（Tablespace）。表空间由\*\*段 （Segment）、区（extent）、页（Page）\*\*组成。

- 开启独立表空间innodb\_file\_per\_table=1，每张表的数据都会存储到一个独立表空间，即表名.ibd文件
- 关闭独占表空间innodb\_file\_per\_table=0，则所有基于InnoDB存储引擎的表数据都会记录到系统表空间，即ibdata1文件

  <br />

表空间是InnoDB物理存储中的最高层，目前的表空间类别包括：

- 系统表空间（System Tablespace）
- 独立表空间（File-per-table Tablespace）
- 通用表空间（General Tablespace）
- 回滚表空间（Undo Tablespace）
- 临时表空间（The Temporary Tablespace）
  ![磁盘结构](../picture/数据库/磁盘结构.png)

#### 2.3.2 存储结构

![存储结构](../picture/数据库/磁盘存储结构.png)
**段：**
表空间由各个段（Segment）组成，创建的段类型分为数据段、索引段、回滚段等。由于InnoDB采用聚簇索引与B+树的结构存储数据，所以事实上数据页和二级索引页仅仅只是B+树的叶子节点，因此数据段称为Leaf node segment，索引段其实指的是B+树的非叶子节点，称为Non-Leaf node
segment。一个段会包含多个区，至少会有一个区，段扩展的最小单位是区。

- 数据段称为Leaf node segment
- 索引段称为Non-Leaf node segment
- 回滚段称为Rollback segment

**区：**
区（Extend）是由连续的页组成的空间，大小固定为1MB，由于默认页大小为16K，因此一个区默认存储64个连续的页。如果页大小调整为4K，则256个连续页组成一个区。为了保证页的连续性，InnoDB存储引擎会一次从磁盘申请4 \~ 5个区。

**页：**
页（Page）是InnoDB的基本存储单位，每个页大小默认为16K，从InnoDB1.2.x版本开始，可通过设置innodb\_page\_size修改为4K、8K、16K。InnoDB首次加载后便无法更改。

```sql
#查看MySQL页大小
showvariableslike'innodb_page_size';
```

MySQL规定一个页上最少存储2个数据项。如果向一个页插入数据时，这个页已经满了，就会从区中分配一个新页。如果向索引树叶子节点中间的一个页中插入数据，如果这个页是满的，就会发生页分裂。

**行**
InnoDB的数据是以行为单位存储的，1个页中包含多个行。在MySQL5.7中，InnoDB提供了4种行格式：Compact、Redundant、Dynamic和Compressed行格式，Dynamic为MySQL5.7默认的行格式。
(17.10 InnoDB Row Formats)\[<https://dev.mysql.com/doc/refman/8.0/en/innodb-row-format.html>]

### 2.4 内存数据入磁盘

本节是围绕这样的问题：BufferPool，ChangeBuffer等机制保证了所有的数据操作都是在内存中完成，那当机器宕机或者断电等不可抗逆的极端情况，内存的数据如何安全的被保存进磁盘的？

**一些概念上的解释：**

\*\*脏页：\*\*对数据的修改操作，首先修改内存结构中缓冲区中的页，缓冲区中的页与磁盘中的页数据不一致，所以称缓冲区中的页为脏页
内存中的数据保存进磁盘的过程，就是“刷脏”的过程。————依靠CheckPoint机制

**持久化数据的过程：**
![内存数据落盘](../picture/数据库/内存数据落盘.png)
在数据库中进行**读取操作**，将从磁盘中读到的页放在缓冲区中，下次再读相同的页时，首先判断该页是否在缓冲区中。若在缓冲区中，称该页在缓冲区中被命中，直接读取该页。否则读取磁盘上的页。
对于数据库中页的**修改操作**，则首先修改在缓冲区中的页，然后再以一定的频率刷新到磁盘上。页从缓冲区刷新回磁盘的操作并不是在每次页发生更新时都触发，而是通过一种称为CheckPoint的机制刷新回磁盘。

**内存数据落盘需要考虑的核心问题：**

1、写入性能如何保证？

- 分散写入操作放在内存中，通过定期批量写入磁盘的方式提高写入效率减少磁盘IO

2、如何持久化？

- 通过CheckPoint机制进行**脏页落盘**
- **日志先行**，所有操作前先写Redo日志

3、数据安全性如何保证？

- 记录操作日志：Force Log at Commit机制与Write Ahead Log（WAL）策略
- CheckPoint机制
- Double Write机制

如果每次一个页发生变化就进行落盘，每次落盘一个页（BufferPool中的页大小是16KB），就会伴随多次I/O操作，性能开销会非常大。同时，如果数据长期保存在内存中，数据也存在风险。对此，InnoDB采用了Write Ahead Log（WAL）策略和Force Log at Commit机制实现事务级别下数据的持久性。

- **Force Log at Commit机制：** 当事务提交时，所有事务产生的日志都必须刷到磁盘。如果日志刷新成功后，缓冲池中的数据刷新到磁盘前数据库发生了宕机，那么重启时，数据库可以从日志中恢复数据。这样可以保证数据的安全性
- **Write Ahead Log（WAL）策略：** 要求数据的变更写入到磁盘前，首先必须将内存中的日志写入到磁盘；InnoDB的WAL（Write Ahead Log）技术的产物就是redo log，对于写操作，永远都是日志先行，先写入redo log确保一致性之后，再对修改数据进行落盘。

综上，有结论———**保证日志的安全，数据就安全了。**

所以，确保日志安全写入磁盘：

- redo日志不会记录完成的一页数据，它只会记录那次（sequence）如何操作了（update,insert）哪页(page)的哪行(row)，所以日志相对于数据足够的瘦。
- 日志是顺序写入，而不是随机写入。
- 日志也不是改一条写一条，而是采用redo日志落盘策略来兼顾安全性与性能！
- 可以通过innodb\_flush\_log\_at\_trx\_commit来控制redo日志刷新到磁盘的策略。
  为了确保每次日志都写入到redo日志文件，在每次将redo日志缓冲写入redo日志后，调用一次fsync操作，将缓冲文件从文件系统缓存中真正写入磁盘。
  ![Redo日志落盘](../picture/数据库/Redo日志落盘.png)

展开说明innodb\_flush\_log\_at\_trx\_commit控制redo日志刷新到磁盘的策略：

- 为0时：事务提交时，不会立即把log buffer里的数据写入到redo log日志文件。而是等待主线程每秒写入一次
  - 如果MySQL崩溃或者服务器宕机，此时内存里的数据会全部丢失，**最多丢失1秒事务**
  - 写入效率最高，但是数据安全最低
- 为1时：每次事务提交时，会将数据将从log buffer写入redo日志文件与文件系统缓存，并同时fsync刷新到磁盘中。
  - 系统默认配置为1，MySQL崩溃已经提交的事务不会丢失，要完全符合ACID必须使用默认设置1。
  - 写入效率最低，但是数据安全最高；
- 为2时：事务提交时，也会将数据写入redo日志文件与文件系统缓存，但是不会调用fsync，而是让操作系统自己去判断何时将缓存写入磁盘。
  - 事务提交都会将数据刷新到操作系统缓冲区，可以认为是已经持久化到磁盘，但没有真正意义上持久化到磁盘。
  - 如果MySQL崩溃已经提交的事务不会丢失。但是如果服务器宕机或者意外断电，操作系统缓存内的数据会丢失，所以最多丢失1秒的事务。

CheckPoint机制
**概念：** Checkpoint要做的事情是将缓冲池中的脏页数据刷到磁盘上。CheckPoint决定了脏页落盘的时机、条件及脏页的选择，不同的CheckPoint做法并不相同。

**CheckPoint要解决什么问题？**

1、**脏页落盘：** 避免数据更改直接操作磁盘

2、**缩短数据库的恢复时间：** 当数据库发生宕机时，数据库不需要重做所有的日志，因为Checkpoint之前的页都已经刷新回磁盘。数据库只需对Checkpoint后的redo日志进行恢复，这样就大大缩短了恢复的时间。

3、**缓冲池不够用时，将脏页刷新到磁盘：** 当缓冲池不够用时，根据LRU算法会溢出最近最少使用的页，若此页为脏页，那么需要强制执行CheckPoint，将脏页也就是页的新版本刷回磁盘

4、**redo日志不可用时，刷新脏页：** 当redo日志出现不可用时，CheckPoint将缓冲池中的页至少刷新到当前redo日志的位置

- 数据库系统对redo日志的设计都是循环使用的，并不是让其无限增大的。
- 如果当数据库宕机恢复操作时，不需要redo日志中的部分redo日志，这部分就可以被覆盖重用。
- InnoDB通过LSN（Log Sequence Number）来标记日志刷新的版本。LSN是8字节的数字，每个页有LSN，redo日志中也有LSN，Checkpoint也有LSN。

Checkpoint分类
在InnoDB存储引擎内部，有两种Checkpoint，分别为：Sharp Checkpoint、Fuzzy Checkpoint

- **sharp checkpoint：** 在关闭数据库的时候，将buffer pool中的脏页全部刷新到磁盘中。
- **fuzzy checkpoint【默认方式】:** 数据库正常运行时，在不同的时机，将部分脏页写入磁盘。仅刷新部分脏页到磁盘，也是为了避免一次刷新全部的脏页造成的性能问题。
  - **Master Thread CheckPoint:** 在Master Thread中，会以每秒或者每10秒一次的频率，将部分脏页从内存中刷新到磁盘，这个过程是异步的。正常的用户线程对数据的操作不会被阻塞。
  - **FLUSH\_LRU\_LIST Checkpoint:** 缓冲池不够用时，根据LRU算法会淘汰掉最近最少使用的页，如果该页是脏页的话，会强制执行CheckPoint，将该脏页刷回磁盘（由Page Cleaner Thread完成）
  - **Async/Sync Flush Checkpoint:** 重做日志不可用的情况，需要强制从脏页列表中选取一些脏页刷盘（由Page Cleaner Thread完成）。由于磁盘是一种相对较慢的存储设备，内存与磁盘的交互是一个相对较慢的过程。innodb\_log\_file\_size定义的是一个相对较大的值，正常情况下，由前面两种checkpoint刷新脏页到磁盘，在前面两种checkpoint刷新脏页到磁盘之后，脏页对应的redo log空间随即释放，一般不会发生Async/Sync Flush checkpoint。
  - **Dirty Page too much:** 即脏页数量太多，导致强制进行Checkpoint。由参数innodb\_max\_dirty\_pages\_pt来控制，默认75（即75%）。当脏页数量占据75%缓冲池时，刷新一部分脏页到磁盘。（由Page Cleaner Thread完成）

写失效的解决——Double Write双写

**1、脏页落盘出现的问题：写失效**

**问题描述：**
脏页进行刷盘，缓冲池内的脏页数据落地到磁盘。因为InnoDB缓存的页大小是16KB（详见：WHY 16KB？），而文件系统一般为4KB，所以在进行刷盘操作时，会存在如下场景：
![写失效](../picture/数据库/写失效.png)
数据库准备刷新脏页时，将16KB的刷入磁盘，但当写入了8KB时，就宕机了这种情况被称为**写失效（partial page write）**

**问题解决：**
![双写](../picture/数据库/DoubleWrite双写.png)
Double Write分成两个部分：

- 内存中的Doublewrite buffer, 大小为2MB，临时缓存即将写入磁盘的数据页
- 磁盘上的Doublewrite buffer，大小为2MB，连续的128个页(16KBx128/1024=2MB)，相当于两个extent

**Double Write脏页刷新流程：**

\*\*1.复制：\*\*脏页刷新时不直接写磁盘，而是先将脏页复制到内存的Doublewrite buffer

\*\*2.顺序写：\*\*内存的Doublewrite buffer分两次，每次1MB顺序地写入共享表空间的物理磁盘上，会立即调用fsync函数同步OS缓存到磁盘中，顺序写性能好

\*\*3.离散写：\*\*内存的Doublewrite buffer最后将页写入各自表空间文件中，离散写较顺序写入差一些

Double write崩溃恢复：
![双写崩溃恢复](../picture/数据库/双写崩溃恢复.png)
操作系统在将页写入磁盘的过程中发生了崩溃，其恢复过程如下：

1.首先InnoDB存储引擎从系统表空间中的Double write中找到该页的一个副本

2.然后将其复制到独立表空间

3.最后清除redo日志，完成数据恢复

<br />

### 2.5 Redo日志

保证事务持久性，支持崩溃恢复

#### 2.5.1 Redo日志的特点

| 特点                            | 说明                         |
| ----------------------------- | -------------------------- |
| 物理日志                          | 记录数据页发生的修改，偏向物理层面的变化       |
| 顺序追加                          | 正常情况下以追加方式写入 Redo Log      |
| 固定容量循环使用                      | 通过 Checkpoint 推进释放可复用空间    |
| Write Ahead Logging(WAL:预写日志) | 先保证日志满足持久化要求，再允许相应脏页写入数据文件 |
| 独立于数据页刷盘                      | 事务提交不要求立即将对应数据页刷入磁盘        |

<br />

#### 2.5.2 Redo日志的作用

| 作用      | 说明                                   |
| ------- | ------------------------------------ |
| 保证事务持久性 | 事务提交后，即使数据库崩溃，也能通过 Redo Log 恢复已提交的修改 |
| 支持崩溃恢复  | 数据库重启时，重放需要恢复的 Redo Log，使数据页达到正确状态   |
| 提升写入性能  | 利用顺序日志写入，避免每次修改数据页都立即进行随机磁盘 I/O      |

## 三、事务篇

### 3.1 InnoDB事务的基础认识

#### 3.2 事务的四大特性

ACID是以下4个词的缩写：

- 原子性（Atomicity）：原子性是指事务是一个不可分割的工作单位，事务中的操作要么都发生，要么都不发生。
- 一致性（Consistency）：事务前后数据的完整性必须保持一致
- 隔离性（Isolation）：多个用户并发访问数据库时，一个用户的事务不能被其它用户的事务所干扰，多个并发事务之间数据要相互隔离。隔离性由隔离级别保。
- 持久性（Durability）：一个事务一旦被提交，它对数据库中数据的改变就是永久性的，接下来即使数据库发生故障也不应该对其有任何影响。

#### 3.3 事务并发问题

1.脏读：一个事务读到了另一个事务未提交的数据

2.不可重复读：一个事务读到了另一个事务已经提交(update)的数据。引发事务中的多次查询结果不
一致

3.虚读/幻读：一个事务读到了另一个事务已经插入(insert)的数据。导致事务中多次查询的结果不一
致

4.丢失更新的问题

#### 3.4 事务并发问题的隔离级别

- read uncommitted读未提交【RU】，一个事务读到另一个事务没有提交的数据
  - 存在：3个问题（脏读、不可重复读、幻读）。
- read committed读已提交【RC】，一个事务读到另一个事务已经提交的数据
  - 存在：2个问题（不可重复读、幻读）。
  - 解决：1个问题（脏读）
- repeatable read:可重复读【RR】，在一个事务中读到的数据始终保持一致，无论另一个事务是否提交
  - 解决：3个问题（脏读、不可重复读、幻读\[+MVCC]）
- serializable串行化，同时只能执行一个事务，相当于事务中的单线程
  - 解决：3个问题（脏读、不可重复读、幻读）

<br />

<br />

### 3.2 事务底层详解

> 隔离级别如何实现？RC是怎么实现的？RR是怎么实现的？

#### 3.2.1 丢失更新问题

具体Case：管理者查询所有用户的存款总额，假设除了用户01和用户01之外，其他用户的存款都为0，用户01、02各有存款1000，所以所有用户的存款总额为2000。但是在查询过程中，用户01会向用户02进行转账操作。
![丢失更新问题](../picture/数据库/丢失更新问题.png)

##### 3.2.1.1 解决方案

###### 3.2.1.1.1 基于锁并发控制LBCC（Lock Based Concurrency Control）

查询总额事务会对读取的行加锁，等到操作结束后再释放所有行上的锁。因为用户A的存款被锁，导致转账操作被阻塞，直到查询总额事务提交并将所有锁都释放。
![LBCC解决丢失更新问题](../picture/数据库/LBCC%E8%A7%A3%E5%86%B3.png)
这种悲观锁的思想，效率是低的

###### 3.2.1.1.2 基于版本并发控制MVCC

查询总额事务先读取了用户A的账户存款，然后转账事务会修改用户A和用户B账户存款，查询总额事务读取用户B存款时不会读取转账事务修改后的数据，而是读取本事务开始时的副本数据【快照数据】。
![MVCC解决丢失更新问题](../picture/数据库/MVCC%E8%A7%A3%E5%86%B3%E6%96%B9%E6%A1%88.png)
MVCC使得普通的SELECT请求不加锁，读写不冲突，显著提高了数据库的并发处理能力。

#### 3.2.2 MVCC实现原理【InnoDB】

MVCC实现原理关键在于数据快照，不同的事务访问不同版本的数据快照，从而实现事务下对数据的隔离级别。虽然说具有多个版本的数据快照，但这并不意味着必须拷贝数据，保存多份数据文件（这样会浪费存储空间），InnoDB通**过事务的Undo日志巧妙地实现了多版本的数据快照。**
注意：数据库没有为每个事务复制一份完整的数据快照，而是通过**事务状态快照 + 历史版本链（UndoLog + ReadView）**，实现了逻辑上的快照读取。
![MVCC实现原理](../picture/数据库/隐藏列默认字段.png)
InnoDB下的表有默认字段和可见字段，默认字段是实现MVCC的关键，默认字段是隐藏的列。默认字段最关键的两个列，一个保存了行的事务ID，一个保存了行的回滚指针。每开始新的事务，都会自动递增产生一个新的事务id。事务开始后，生成当前事务影响行的ReadView。当查询时，需要用当前查询的事务id与ReadView确定要查询的数据版本。

##### 3.2.2.1 Undo日志

Undo Log（回滚日志）是 InnoDB 为了**支持事务回滚和 MVCC** 而维护的一种日志。它记录的是数据修改之前的信息，或者说，记录了如何撤销某次修改所需的信息。
Undo日志保存了记录修改前的快照。所以，对于更新和删除操作，InnoDB并不是真正的删除原来的记录，而是设置记录的delete mark为1。因此为了解决数Page和Undo日志膨胀问题，则需要回收机制进行清理Undo日志。
根据行为的不同Undo日志分为两种：InsertUndoLog和UpdateUndoLog。

**前置知识：** 聚簇索引记录中的隐藏字段——InnoDB 的聚簇索引记录除了用户定义的字段之外，还包含一些隐藏字段。

| 隐藏字段          | 作用                                  |
| ------------- | ----------------------------------- |
| DB\_TRX\_ID   | 记录最后一次修改该记录的事务ID                    |
| DB\_ROLL\_PTR | 回滚指针，指向该记录对应的 Undo Log 信息,可以找到之前的版本 |
| DB\_ROW\_ID   | 如果表没有定义合适的聚簇索引，InnoDB 会生成内部行ID      |

**1）Insert Undo日志：是在Insert操作中产生的Undo日志**
insert操作的记录只对事务本身可见，对于其它事务此记录是不可见的，所以Insert Undo Log可以在事务提交后直接删除而不需要进行回收操作。

```sql
Insert into tab_user(id,name,age,address) values (10,'麦麦',23,'beijing')
```

**事务01:** 初始状态，Insert操作记录只对本事务可见，对其他事务不可见，所以事务提交后直接删除Undo日志无需回收
![insertUndoLog](../picture/数据库/insertUndoLog.png)

**2)Update Undo日志：是Update或Delete操作中产生的Undo日志**

```sql
#事务2：
update tab_user set name='雄雄',age=18 whereid=10;
#当事务2使用Update语句修改该行数据时，会首先使用写锁锁定目标行，将该行当前的值复制到Undo
中，然后再真正地修改当前行的值，最后填写事务ID，使用回滚指针指向Undo中修改前的行
```

事务02:第一次修改，Update操作对已经存在行记录产生影响，为了实现MVCC，修改提交事务后，不能立即删除UpdateUndo日志而是会将其存入UndoLog链表中，等待Purge线程回收。
![updateUndo1](../picture/数据库/updateUndo1.png)

事务03进而继续修改：

```sql
update tab_user set name='迪迪',age=16 where id=10;
```

![updateUndoLog3](../picture/数据库/updateUndoLog3.png)

###### 3.2.2.1.1 Undo日志的逻辑存储结构

很重要的一点：Undo log和普通的InnoDB数据页一样，所以会受Buffer Pool的缓存管理
![undoLog逻辑存储结构](../picture/数据库/undoLogl逻辑存储结构.png)

###### 3.2.2.1.2 Undo Log版本链机制

![InnoDBUndoLog版本链示意图](../picture/数据库/InnoDBUndoLog版本链示意图.png)

##### 3.2.2.2 ReadView

MVCC的一个核心问题是：**判断版本链中的哪个版本是当前事务可见的**

- 对于使用RU隔离级别的事务来说，直接读取记录的最新版本就好了，不需要Undo log。
- 对于使用串行化隔离级别的事务来说，使用加锁的方式来访问记录，不需要Undo log。
- 对于使用RC和RR隔离级别的事务来说，需要用到undo日志的版本链。

ReadView 不是一张“已提交事务表”，而是**生成快照那一刻的活跃事务名单**：它记录当时哪些读写事务还没提交，再用两个水位线（最小活跃 id、下一个待分配 id）快速判断某个版本是快照前还是快照后产生的。

| 字段                 | 含义                                           | 在判断中的作用                       |
| ------------------ | -------------------------------------------- | ----------------------------- |
| `m_ids`            | 生成 ReadView 时活跃的读写事务 id 列表                   | 版本的事务 id 在列表里 → 快照时未提交 → 不可见  |
| `m_up_limit_id`    | 低水位，`m_ids` 中的最小值（无活跃事务时等于 `m_low_limit_id`） | 版本的事务 id 比它小 → 快照前已提交 → 可见    |
| `m_low_limit_id`   | 高水位，生成 ReadView 时下一个待分配的事务 id                | 版本的事务 id 大于等于它 → 快照后才开始 → 不可见 |
| `m_creator_trx_id` | 生成该 ReadView 的事务 id                          | 等于它 → 自己改的 → 可见               |

> 这两个名字容易记反：`up_limit` 是低水位（下界），`low_limit` 是高水位（上界）。

**ReadView 生成的时机：** RR 在事务内第一次 SELECT 时生成，之后整个事务复用；RC 则是每条 SELECT 都重新生成。

整体机制：**Undo Log 提供旧版本，ReadView 决定旧版本能不能读**。

**可见性判断规则**（按顺序执行，命中即停）：

| 顺序 | 条件                           | 结论          |
| -- | ---------------------------- | ----------- |
| 1  | `trx_id == m_creator_trx_id` | 可见（自己的修改）   |
| 2  | `trx_id < m_up_limit_id`     | 可见（快照前已提交）  |
| 3  | `trx_id >= m_low_limit_id`   | 不可见（快照后才开始） |
| 4  | `trx_id` 在 `m_ids` 中         | 不可见（快照时仍活跃） |
| 5  | 其余情况                         | 可见（快照前已提交）  |

## 四、索引篇

### 4.1 索引的优势和劣势

> 所描述索引的结构是B+树
> **优势：**

- 可以提高数据检索的效率，降低数据库的I/O成本，类似于书的目录。
- 通过索引列对数据进行排序，降低数据排序的成本，降低了CPU的消耗。
  - 被索引的列会自动进行排序，包括【单列索引】和【组合索引】，只是组合索引的排序要复杂一些。
  - 如果按照索引列的顺序进行排序，对应order by语句来说，效率就会提高很多。
    **劣势：**
- 索引会占据磁盘空间
- 索引虽然会提高查询效率，但是会降低更新表的效率。比如每次对表进行增删改操作，MySQL不仅要保存数据，还要维护索引文件。

### 4.2 索引的类型

按照索引列的数量分类：

- 单列索引：索引中只有一个列
  - 主键索引：索引列中的值必须是唯一的不允许有空值。
  - 普通索引：MySQL中基本索引类型，没有什么限制，允许在定义索引的列中插入重复值和空值
  - 唯一索引：索引列中的值必须是唯一的，但是允许为空值
  - 全文索引：只能在文本类型CHAR，VARCHAR，TEXT类型字段上创建全文索引。字段长度比较大时，如果创建普通索引，在进行like模糊查询时效率比较低，这时可以创建全文索引。MyISAM和InnoDB中都可以使用全文索引。
    - InnoDB全文索引，官网介绍：<https://dev.mysql.com/doc/refman/5.7/en/innodb-fulltext-index.html>
      - 全文搜索时候，全文索引一般很少使用，数据量比较少或者并发度低的时候可以用。但是数据量大或者并发度高的时候一般是用专业的工具Lucene，ES，Solr
  - 空间索引：MySQL在5.7之后的版本支持了空间索引，而且支持OpenGIS几何数据模型。MySQL在空间索引这方面遵循OpenGIS几何数据模型规则。
  - 前缀索引：在文本类型如CHAR，VARCHAR，TEXT类列上创建索引时，可以指定索引列的长度，但是数值类型不能指定。
- 组合索引：使用2个以上的字段创建的索引
  - 组合索引的使用，需要遵循**最左前缀原则**————本质原因是要遵循B+树的搜索性质
  - 一般情况下，**建议使用组合索引代替单列索引**

### 4.3 索引的数据结构

#### 4.3.1 索引需求分析

**对索引的基本功能要求：**

- **等值查询：** 根据某个值查找数据，比如：`select * from t_user where age=76`
- **范围查询：** 根据某个范围区间查找数据，比如：`select * from t_user where age>=76 and age<=86`
- 排序
- 分组

**对索引的性能要去：**

- 执行时间：通过索引，查询数据的时间尽可能小
- 存储空间：索引不要消耗太多的内存空间和磁盘空间

#### 4.3.2 索引结构分析

> 数据结构演示网站：(Data Structure Visualizations)\[<https://www.cs.usfca.edu/~galles/visualization/Algorithms.html?clienttype=21&version=8.8.5&from=mac_yunguanjia&channel=1099b&privilege=chatAiMac&pri_extra=>]

**Hash表：** 查询和数据的插入，时间复杂度可以做到O(1)， 但是不支持范围查询，数据分布稀疏，不适合聚合
**二叉搜索树：** 悲观情况下，容易退化成链表，时间复杂度高
**平衡二叉树：** 不会退化成链表，但是频繁调整平衡也是一个问题
**红黑树：** 不会频繁调整平衡，但是每个节点都会保存数据，这本身不适合外部磁盘排序
**B树：** 多叉树，每个节点尽可能存储数据，整体树的高度变矮，但是IO开销仍然可以进一步优化，且不支持范围查询
**B+树：** 非叶子节点不存储数据，只存键值，但不支持范围查询
**B+树改进：** 叶子节点之间用双向链表连接，支持范围查询

### 4.4 InnoDB索引

#### 4.4.1 InnoDB索引简介

每个InnoDB表都有一个聚簇索引，也叫聚集索引。聚簇索引使用B+树构建，叶子节点存储的数据是整行记录。一般情况下，聚簇索引等同于主键索引，当一个表没有创建主键索引时，InnoDB会自动创建一个ROWID字段来构建聚簇索引
除聚簇索引之外的所有索引都称为辅助索引。在中InnoDB，辅助索引中的叶子节点存储的数据都是该行的主键值。在检索时，InnoDB使用此主键值在聚簇索引中搜索行记录。

#### 4.4.2 索引的Case

```sql
CREATE TABLE `t_user_innodb` (
    `id` INT NOT NULL AUTO_INCREMENT,
    `username` VARCHAR(20) DEFAULT NULL,
    `age` INT DEFAULT NULL,
    PRIMARY KEY (`id`) USING BTREE,
    KEY `idx_age` (`age`) USING BTREE
) ENGINE=InnoDB;

INSERT INTO `t_user_innodb` VALUES (15, 'Nick', 5);
INSERT INTO `t_user_innodb` VALUES (18, 'Zero', 22);
INSERT INTO `t_user_innodb` VALUES (20, 'Tom', 34);
INSERT INTO `t_user_innodb` VALUES (30, 'Nick', 55);
INSERT INTO `t_user_innodb` VALUES (49, 'Mary', 22);
INSERT INTO `t_user_innodb` VALUES (50, 'James', 77);
INSERT INTO `t_user_innodb` VALUES (56, 'John', 89);
INSERT INTO `t_user_innodb` VALUES (77, 'Lily', 100);

```

##### 4.4.2.1 主键索引

- 主键索引的叶子节点会存储数据行，辅助索引只会存储主键值。
- InnoDB要求表必须有一个主键索引(MyISAM可以没有)。
  ![主键索引图](../picture/数据库/主键索引图.png)
  OK，我现在进行一个等值查询：`select * from t_user_innodb where id=30`
  分析下会进行多少次IO——
- 先在主键树中从根节点开始检索，将根节点加载到内存，比较30<56，走左路。（1次磁盘IO）
- 将左子树节点加载到内存中，比较20<30<49，向下检索。（1次磁盘IO）
- 检索到叶节点，将节点加载到内存中遍历，比较20<30，30=30。查找到值等于30的索引项，直接可以获取整行数据。将改记录返回给客户端。（1次磁盘IO）

总的磁盘IO次数：3

##### 4.4.2.2 辅助索引

- 除聚簇索引之外的所有索引都称为辅助索引，InnoDB的**辅助索引只会存储主键值**而非磁盘地址。
- 使用辅助索引需要检索两遍索引：
  - 首先检索辅助索引获得主键
  - 然后使用主键到主索引中检索获得记录。

以表t\_user\_innodb的age列为例，age索引的索引结果如下图。底层叶子节点的按照（age，id）的顺序排序，先按照age列从小到大排序，age列相同时按照id列从小到大排序。
![辅助索引](../picture/数据库/辅助索引.png)

##### 4.4.2.3 回表查询

等值查询的分析，案例sql`select * from t_user_innodb where age=22`
![回表查询](../picture/数据库/回表查询.png)
辅助索引树上的叶子节点不存完整的行记录，走完辅助索引还需要回到主键索引上再次查询

#### 4.4.3 组合索引

##### 4.4.3.1 组合索引存储结构

表t\_multiple\_index，id为主键列，创建了一个联合索引idx\_abc(a,b,c)，构建的B+树索引结构如图所示。索引树中节点中的索引项按照（a，b，c）的顺序从大到小排列，先按照a列排序，a列相同时按照b
列排序，b列相同按照c列排序。在最底层的叶子节点中，如果两个索引项的a，b，c三列都相同，索引项按照主键id排序。所以组合索引的最底层叶子节点中不存在完全相同的索引项。

```sql
CREATE TABLE `t_multiple_index` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `a` INT(11) DEFAULT NULL,
    `b` INT(11) DEFAULT NULL,
    `c` VARCHAR(10) DEFAULT NULL,
    `d` VARCHAR(10) DEFAULT NULL,
    PRIMARY KEY (`id`) USING BTREE,
    KEY `idx_abc` (`a`, `b`, `c`)
) ENGINE=InnoDB;

INSERT INTO `t_multiple_index` (`a`, `b`, `c`, `id`, `d`)
VALUES (1, 1, '4', 5, 'dll');

INSERT INTO `t_multiple_index` (`a`, `b`, `c`, `id`, `d`)
VALUES (1, 5, '4', 2, 'doc');

INSERT INTO `t_multiple_index` (`a`, `b`, `c`, `id`, `d`)
VALUES (5, 3, '6', 7, 'img');

INSERT INTO `t_multiple_index` (`a`, `b`, `c`, `id`, `d`)
VALUES (13, 14, '3', 4, 'xml');

INSERT INTO `t_multiple_index` (`a`, `b`, `c`, `id`, `d`)
VALUES (13, 16, '4', 1, 'txt');

INSERT INTO `t_multiple_index` (`a`, `b`, `c`, `id`, `d`)
VALUES (13, 16, '5', 3, 'pdf');

INSERT INTO `t_multiple_index` (`a`, `b`, `c`, `id`, `d`)
VALUES (13, 16, '5', 6, 'exe');

INSERT INTO `t_multiple_index` (`a`, `b`, `c`, `id`, `d`)
VALUES (14, 14, '14', 8, 'ddd');
```

![组合索引](../picture/数据库/组合索引.png)
ps：这里不确定非叶节点有没有存储“主键”

##### 4.4.3.2 组合索引查找方式

`select * from t_multiple_index where a=13 and b=16 and c=4`
1.先在索引树中从根节点开始检索，将根节点加载到内存，先比较a列，a=14，14>13，走左路。（1次磁盘IO）
2.将左子树节点加载到内存中，先比较a列，a=13，比较b列b=16，14<16，走右路，向下检索。（1次磁盘IO）
3.达到叶节点，将节点加载到内存中从前往后遍历比较。（1次磁盘IO）
第一项（13,14,3,id=4）：先比较a列，a=13，比较b列b=14，b!=16不符合要求，丢弃。
第二项（13,14,4,id=1）：一样的比较方式，a=13，b=16，c=4满足筛选条件。取出索引data值即主键id=1，再去主键索引树中检索id=1的数据放入结果集中。（回表：3次磁盘IO）
第三项（13,14,5,id=3）：a=13，b=16，c!=4不符合要求，丢弃。查询结束。
4.最后得到1条符合筛选条件，将查询结果集返给客户端。

##### 4.4.3.3 最左前缀匹配原则

使用组合索引查询时，mysql会一直向右匹配直至遇到范围查询(>、<、between、like)就停止“定位”

- 最左前缀匹配原则和联合索引的索引存储结构和检索方式是有关系的。
- 在组合索引树中，最底层的叶子节点按照第一列a列从左到右递增排列，但是b列和c列是无序的，b列只有在a列值相等的情况下小范围内递增有序，而c列只能在a，b两列相等的情况下小范围内递增有序。
- 所以当我们使用where a=13 and b=16 and c=4去查询数据的时候，B+树会先比较a列来确定下一步应该搜索的方向，往左还是往右。如果a列相同再比较b列。但是如果查询条件没有a列，B+树就不知道第一步应该从哪个节点查起。

没有用到索引的case：

```sql
select * from t_multiple_index where b=16 and c=4;
select * from t_multiple_index where c=4;
```

一颗索引树等价与三颗索引树，从另一方面来说，组合索引也为我们节省了磁盘空间。所以在业务中尽量选用组合索引，**能使用组合索引就不要使用单列索引。**

##### 4.4.3.4 组合索引创建原则

1.频繁出现在where条件中的列，建议创建组合索引。
2.频繁出现在order by和group by语句中的列，建议按照顺序去创建组合索引。order by a,b需要组合索引列顺序（a,b）。如果索引的顺序是（b,a），是用不到索引的。
3.常出现在select语句中的列，也建议创建组合索引（与覆盖索引有关系！）。

#### 4.4.4 覆盖索引

覆盖索引是一种查询手段，旨在查询结果不需要进行回表

case：`select a,b from t_multiple_index where a=13 and b=16;`，查询所需的列的值在二级索引树上都有，所以不用回表查询

#### 4.4.5 索引条件下推ICP

ICP:

- 可以减少存储引擎必须访问基表的次数以及MySQL服务器必须访问存储引擎的次数。**组合索引查询优化的手段**
- 主要作用于组合索引中不满足最左前缀的索引条件
- 可以通过参数optimizer\_switch控制ICP的开始和关闭。

```sql
#optimizer_switch优化相关参数开关
mysql>show VARIABLES like'optimizer_switch';
#关闭ICP
SET optimizer_switch='index_condition_pushdown=off';
#开启ICP
SET optimizer_switch='index_condition_pushdown=on'; 
```

Case：`select * from t_multiple_index where a=13 and b>15 and c='5' and d='pdf' `

**关闭索引下推ICP**
![ICP关闭](../picture/数据库/ICP关闭.png)
会进行三次回表，具体步骤如下：
1.执行器使用索引(a,b,c)，筛选条件a=13 and b>15，调用存储引擎"下一行"接口。根据最左前缀原
则联合索引检索定位到索引项（13,16,4,id=1），然后使用id=1回表查询，获得id=1的行记录。返
回给MySQL服务层，MySQL服务层使用剩余条件c=5 and d='pdf'过滤，不符合要求，直接丢弃。
2.执行器调用"下一行"接口，存储引擎遍历向后找到索引项（13,16,5,id=3）,使用id=3回表获得id=3
的行记录。返回给MySQL服务层，MySQL服务层使用剩余条件c=5 and d='pdf'过滤，符合要求，
缓存到结果集。
3.执行器调用"下一行"接口，存储引擎遍历向后找到索引项（13,16,5,id=6）,使用id=6回表获得id=6
的行记录。返回给MySQL服务层，MySQL服务层使用剩余条件c=5 and d='pdf'过滤，不符合要
求，直接丢弃。
4.执行器调用"下一行"接口，存储引擎遍历向后找到索引项（14,14,14,id=8）不满足筛选条件，执行
器终止查询。
5.最终获取一条记录，返回给客户端。

具体的Explain执行情况：
![关闭ICP](../picture/数据库/关闭ICP.png)

**开启索引下推**

> 范围列之后的列，只能靠ICP过滤

![ICP开启](../picture/数据库/ICP开启.png)
减少了回表次数，说明部分计算被引擎层消化了
使用ICP时，具体步骤如下：
1.执行器使用索引(a,b,c)，筛选条件a=13 and b>15 and c=5，调用存储引擎"下一行"接口。根据最
左前缀原则联合索引检索定位到索引项（13,16,4,id=1），然后使用ICP下推条件c=5判断，不满足
条件，直接丢弃。————**索引列定位到a=13 and b>15, 后面的列不能用于定位，c='5'退化成索引内的过滤条件（ICP），而不是查找边界**
2.向后遍历判断索引项（13,16,5,id=3），满足筛选条件a=13 and b>15 and c=5，使用id=3回表获
得id=3的行记录。返回给MySQL服务层，MySQL服务层使用剩余条件d='pdf'过滤，符合要求，缓
存到结果集。
3.执行器调用"下一行"接口，存储引擎遍历向后找到索引项（13,16,5,id=6）,满足筛选条件a=13 and
b>15 and c=5，使用id=6回表获得id=6的行记录。返回给MySQL服务层，MySQL服务层使用剩
余条件d='pdf'过滤，不符合要求，直接丢弃。
4.执行器调用"下一行"接口，存储引擎遍历向后找到索引项（14,14,14,id=8）不满足筛选条件，执行
器终止查询。
5.最终获取一条记录，返回给客户端。

![索引下推开启](../picture/数据库/索引下推开启.png)
注：使用了索引下推，可以在Extra列中看到`Using index condition`

**总结：**

- 不使用ICP，不满足最左前缀的索引条件的比较是在Server层进行的，非索引条件的比较是在Server层进行的。
- 使用ICP，所有的索引条件的比较是在存储引擎层进行的，非索引条件的比较是在Server层进行的。

对比使用ICP和不使用ICP，可以看到**使用ICP可以有效减少回表查询次数和返回给服务层的记录数**，从而减少了磁盘IO次数和服务层与存储引擎的交互次数。

#### 4.4.6 索引创建原则

##### 4.4.6.1 创建索引的情况

1. 频繁出现在where条件字段，order排序，group by分组字段
2. select频繁查询的列，考虑是否需要创建联合索引（覆盖索引，不回表）
3. 多表join关联查询，on字段两边的字段都要创建索引

##### 4.4.6.2 索引优化建议

1.表记录很少不需创建索引：索引是要有存储的开销
2.一个表的索引个数不能过多：
（1）空间：浪费空间。每个索引都是一个索引树，占据大量的磁盘空间。
（2）时间：更新（插入/Delete/Update）变慢。需要更新所有的索引树。太多的索引也会增加优化器的选择时间。
所以索引虽然能够提高查询效率，索引并不是越多越好，应该只为需要的列创建索引。
3.频繁更新的字段不建议作为索引：频繁更新的字段引发频繁的页分裂和页合并，性能消耗比较高。
4.区分度低的字段，不建议建索引：
比如性别，男，女；比如状态。区分度太低时，会导致扫描行数过多，再加上回表查询的消耗。
如果使用索引，比全表扫描的性能还要差。这些字段一般会用在组合索引中。
姓名，手机号就非常适合建索引。
5.在InnoDB存储引擎中，主键索引建议使用自增的长整型，避免使用很长的字段：
主键索引树一个页节点是16K，主键字段越长，一个页可存储的数据量就会越少，比较臃肿，查询时尤其是区间查询时磁盘IO次数会增多。辅助索引树上叶子节点存储的数据是主键值，主键值越长，一个页可存储的数据量就会越少，查询时磁盘IO次数会增多，查询效率会降低。
6.不建议用无序的值作为索引：例如身份证、UUID。更新数据时会发生频繁的页分裂，页内数据不紧凑，浪费磁盘空间。
7.尽量创建组合索引，而不是单列索引：
优点：
（1）1个组合索引等同于多个索引效果，节省空间。
（2）可以使用覆盖索引
创建原则：组合索引应该把频繁用到的列、区分度高的值放在前面。频繁使用代表索引的利用率
高，区分度高代表筛选粒度大，这样做可昀大限度利用索引价值，缩小筛选范围

#### 4.4.7 索引失效实验分析

##### 4.4.7.1 实验准备

###### 4.4.7.1.1 表结构和索引

```sql
CREATE DATABASE IF NOT EXISTS index_lab
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

USE index_lab;
SET NAMES utf8mb4;

DROP TABLE IF EXISTS digits;
CREATE TABLE digits (d TINYINT NOT NULL PRIMARY KEY) ENGINE = InnoDB;
INSERT INTO digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9);

DROP TABLE IF EXISTS t_user;
CREATE TABLE t_user (
  id           INT UNSIGNED     NOT NULL AUTO_INCREMENT,
  user_no      VARCHAR(16)      NOT NULL,
  name         VARCHAR(32)      NOT NULL,
  email        VARCHAR(64)      NOT NULL,
  age          TINYINT UNSIGNED NOT NULL,
  city         VARCHAR(16)      NOT NULL,
  status       TINYINT UNSIGNED NOT NULL,
  score        DECIMAL(5,1)     NOT NULL,
  remark       VARCHAR(64)      DEFAULT NULL,
  bio          VARCHAR(128)     NOT NULL,
  created_at   DATETIME         NOT NULL,
  PRIMARY KEY (id),
  KEY idx_user_no (user_no),
  KEY idx_name (name),
  KEY idx_age (age),
  KEY idx_city_status_created (city, status, created_at),
  KEY idx_status (status),
  KEY idx_created (created_at),
  KEY idx_remark (remark)
) ENGINE = InnoDB;
```

###### 4.4.7.1.2 造20万数据

```sql
INSERT INTO t_user
  (id, user_no, name, email, age, city, status, score, remark, bio, created_at)
SELECT n,
       LPAD(n, 8, '0'),
       CONCAT('user_', LPAD(n, 6, '0')),
       CONCAT('u', n, '@example.com'),
       18 + k % 60,
       ELT(1 + (n - 1) % 20,
           '北京','上海','广州','深圳','杭州',
           '成都','武汉','西安','南京','重庆',
           '苏州','天津','长沙','郑州','东莞',
           '青岛','合肥','佛山','宁波','昆明'),
       CASE WHEN k % 100 < 80 THEN 0
            WHEN k % 100 < 85 THEN 1
            WHEN k % 100 < 90 THEN 2
            WHEN k % 100 < 95 THEN 3
            ELSE 4 END,
       ROUND(((k * 37) % 1000) / 10, 1),
       IF(k % 10 < 3, CONCAT('note-', k % 100), NULL),
       CONCAT('bio of user ', n, ' lorem ipsum dolor sit amet'),
       TIMESTAMP('2025-01-01 00:00:00')
         + INTERVAL (k % 365) DAY
         + INTERVAL ((k * 37) % 86400) SECOND
FROM (
  SELECT a.d + b.d*10 + c.d*100 + d.d*1000 + e.d*10000 + f.d*100000 + 1 AS n,
         FLOOR((a.d + b.d*10 + c.d*100 + d.d*1000 + e.d*10000 + f.d*100000) / 20) AS k
  FROM digits a
  CROSS JOIN digits b
  CROSS JOIN digits c
  CROSS JOIN digits d
  CROSS JOIN digits e
  CROSS JOIN digits f
) x
WHERE n <= 200000;

ANALYZE TABLE t_user;
```

**数据的分布：**

| 维度           | 分布                                     |
| ------------ | -------------------------------------- |
| 总行数          | 200,000                                |
| `status`     | `0`：160,000（80%）；`1`\~`4`：各 10,000（5%） |
| `city`       | 20 个城市，各 10,000 行                      |
| `age`        | 18\~77，共 60 个值，基本均匀                    |
| `remark`     | `NULL` 140,000；非 `NULL` 60,000         |
| `created_at` | 2025 年全年，按天分布                          |

`city` 和 `status` 是由不同的 `k` 生成的，刻意避免了“同一城市只对应一个状态”这种相关性——否则复合索引的基数会被数据分布误导。

##### 4.4.7.2 Explain参数说明

###### 4.4.7.2.1 `key_len` ：实际使用的索引长度

> MySQL 实际决定使用的索引键长度，单位是字节。key\_len 可以帮助判断多列索引实际使用了多少个索引部分。用于反推

| 列/索引                     | 类型                             | `key_len` | 说明                    |
| ------------------------ | ------------------------------ | --------- | --------------------- |
| `id`                     | `INT UNSIGNED`                 | 4         | 主键                    |
| `age`                    | `TINYINT UNSIGNED`             | 1         | 单列索引                  |
| `user_no`                | `VARCHAR(16)` utf8mb4          | 66        | `16×4 + 2`            |
| `name`                   | `VARCHAR(32)` utf8mb4          | 130       | `32×4 + 2`            |
| `remark`                 | `VARCHAR(64)` utf8mb4 NULL     | 259       | `64×4 + 2 + 1`（可空加 1） |
| `city`                   | `VARCHAR(16)` utf8mb4          | 66        | 复合索引第一段               |
| `city,status`            | `VARCHAR(16)+TINYINT`          | 67        | 66 + 1                |
| `city,status,created_at` | `VARCHAR(16)+TINYINT+DATETIME` | 72        | 66 + 1 + 5            |

###### 4.4.7.2.2 `possible_keys` 与 `key` 的区别

possible\_keys:可能使用的索引,优化器考虑的索引
key:优化器最终决定使用的索引 ———— key 不一定是 possible\_keys 中的索引。

###### 4.4.7.2.3 其他参数

| 参数(列)      | 重要的值或含义                                                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Extra`    | `Using index`：覆盖索引，无需额外回表; `Using index condition`:索引条件下推（ICP）;`Using filesort`:需要额外server层排序； `Using where`:使用 WHERE 条件过滤记录                           |
| `type`     | `const`:通过主键或唯一索引等值查询，最多匹配一行; `eq_ref`:多表 JOIN 时，通过主键或唯一索引匹配一行;`ref`:使用非唯一索引进行等值查找;`index_merge`:合并多个索引的扫描结果;`range`:索引范围扫描;`index`: 全索引扫描;`ALL`:全表扫描; |
| `rows`     | 优化器估算的扫描行数，单位是行                                                                                                                                        |
| `filtered` | 预计过滤比例，当前表访问完成后，预计有多少百分比的记录能够通过剩余过滤条件                                                                                                                  |
| `ref`      | 索引查找时使用的比较值。`const`:使用常量比较；`func`:使用函数比较；`数据库名.表名.列名`:使用另一张表的列进行比较；`NULL`:没有适用的ref值                                                                    |

##### 4.4.7.3 一些工具用法

###### 4.4.7.3.1 传统Explain看计划形状

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE id = 12345;

EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE user_no = '00012345';

EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE age = 30;
```

```text
+----+-------------+--------+------+---------------+-------------+---------+-------+------+-------+
| id | select_type | table  | type | possible_keys | key         | key_len | ref   | rows | Extra |
+----+-------------+--------+------+---------------+-------------+---------+-------+------+-------+
|  1 | SIMPLE      | t_user | const| PRIMARY       | PRIMARY     | 4       | const |    1 | NULL  |
|  1 | SIMPLE      | t_user | ref  | idx_user_no   | idx_user_no | 66      | const |    1 | NULL  |
|  1 | SIMPLE      | t_user | ref  | idx_age       | idx_age     | 1       | const | 3340 | NULL  |
+----+-------------+--------+------+---------------+-------------+---------+-------+------+-------+
```

`type` 的常见值从好到差大致是：`system/const` → `eq_ref` → `ref` → `range` → `index` → `ALL`。`index` 是**全索引扫描**，不是“用了索引就快”；`ALL` 是全表扫描。

###### 4.4.7.3.2 Explain ANALYZE看真实行数与耗时

```sql
EXPLAIN ANALYZE SELECT * FROM t_user WHERE status = 0;
EXPLAIN ANALYZE SELECT * FROM t_user WHERE status = 4;
```

```text
-> Index lookup on t_user using idx_status (status = 0)
   (cost=17239 rows=113928) (actual time=0.203..268 rows=160000 loops=1)

-> Index lookup on t_user using idx_status (status = 4)
   (cost=8032 rows=18618) (actual time=0.191..34 rows=10000 loops=1)
```

###### 4.4.7.3.4 SHOW WARNINGS

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE user_no = 12345;

SHOW WARNINGS;
```

```text
+---------+------+---------------------------------------------------------------------------------------------+
| Level   | Code | Message                                                                                     |
+---------+------+---------------------------------------------------------------------------------------------+
| Warning | 1739 | Cannot use ref access on index 'idx_user_no' due to type or collation conversion on field ...|
| Warning | 1739 | Cannot use range access on index 'idx_user_no' due to type or collation conversion on field...|
+---------+------+---------------------------------------------------------------------------------------------+
```

隐式转换

##### 4.4.7.4 原因一：在索引列上做函数/运算

###### 4.4.7.4.1 复现：`DATE(created_at)` 让 `idx_created` 失效

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user
WHERE DATE(created_at) = '2025-06-01';

EXPLAIN ANALYZE
SELECT * FROM t_user
WHERE DATE(created_at) = '2025-06-01';
```

```text
+----+-------------+--------+------+---------------+------+---------+------+--------+-------------+
| id | select_type | table  | type | possible_keys | key  | key_len | ref  | rows   | Extra       |
+----+-------------+--------+------+---------------+------+---------+------+--------+-------------+
|  1 | SIMPLE      | t_user | ALL  | NULL          | NULL | NULL    | NULL | 213039 | Using where |
+----+-------------+--------+------+---------------+------+---------+------+--------+-------------+

-> Filter: (cast(t_user.created_at as date) = '2025-06-01')
   (cost=26651 rows=213039) (actual time=36..1929 rows=540 loops=1)
    -> Table scan on t_user
       (cost=26651 rows=213039) (actual time=0.106..1908 rows=200000 loops=1)
```

`possible_keys` 是 `NULL`：优化器连 `idx_created` 都没法作为候选，因为索引里存的是 `created_at` 的原始值，不是 `DATE(created_at)` 的结果。要对每一行先算 `DATE()`，才能和常量比较；B+ 树的有序性在这里完全用不上。

`rows` 是采样估算，重跑时可能看到 11 万～22 万之间的不同值，`actual time` 也受缓存影响；判断依据是 **`type=ALL`、`possible_keys=NULL`**，不是具体数字。

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user
WHERE created_at >= '2025-06-01'
  AND created_at <  '2025-06-02';

EXPLAIN ANALYZE
SELECT * FROM t_user
WHERE created_at >= '2025-06-01'
  AND created_at <  '2025-06-02';
```

```text
+----+-------------+--------+-------+---------------+-------------+---------+------+------+-----------------------+
| id | select_type | table  | type  | possible_keys | key         | key_len | ref  | rows | Extra                 |
+----+-------------+--------+-------+---------------+-------------+---------+------+------+-----------------------+
|  1 | SIMPLE      | t_user | range | idx_created   | idx_created | 5       | NULL |  540 | Using index condition |
+----+-------------+--------+-------+---------------+-------------+---------+------+------+-----------------------+

-> Index range scan on t_user using idx_created
   over ('2025-06-01 00:00:00' <= created_at < '2025-06-02 00:00:00')
   (cost=340 rows=540) (actual time=0.151..5.87 rows=540 loops=1)
```

同样的语义，从 1.9 秒降到 5.87 毫秒。**函数不是“慢”，而是把可定位的 `range` 变成了逐行 `filter`。**

##### 4.4.7.5 原因二：隐式类型转换

###### 4.4.7.5.1 字符串列与数字比较：列被转成 `DOUBLE`

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE user_no = 12345;

SHOW WARNINGS;
```

```text
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
| id | select_type | table  | type | possible_keys | key  | key_len | ref  | rows   | filtered | Extra       |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
|  1 | SIMPLE      | t_user | ALL  | idx_user_no   | NULL | NULL    | NULL | 213039 |    10.00 | Using where |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+

+---------+------+---------------------------------------------------------------------------------------------+
| Level   | Code | Message                                                                                     |
+---------+------+---------------------------------------------------------------------------------------------+
| Warning | 1739 | Cannot use ref access on index 'idx_user_no' due to type or collation conversion on field ...|
| Warning | 1739 | Cannot use range access on index 'idx_user_no' due to type or collation conversion on field...|
+---------+------+---------------------------------------------------------------------------------------------+
```

`user_no` 是 `VARCHAR`，常量 `12345` 是数字。MySQL 在比较前会把**字符串列**转成 `DOUBLE`（而不是把数字转成字符串），于是索引里的字符串顺序与转换后的数值顺序不一致，B+ 树无法定位。

##### 4.4.7.6 原因三：`LIKE` 与通配符的位置

###### 4.4.7.6.1 前导 `%`：没有可定位的前缀

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE name LIKE '%012345';

EXPLAIN ANALYZE
SELECT * FROM t_user WHERE name LIKE '%012345';
```

```text
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
| id | select_type | table  | type | possible_keys | key  | key_len | ref  | rows   | filtered | Extra       |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
|  1 | SIMPLE      | t_user | ALL  | NULL          | NULL | NULL    | NULL | 227856 |    11.11 | Using where |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+

-> Filter: (t_user.`name` like '%012345')
   (cost=27219 rows=25315) (actual time=41..1550 rows=1 loops=1)
    -> Table scan on t_user
       (cost=27219 rows=227856) (actual time=0.0722..1518 rows=200000 loops=1)
```

`LIKE '%012345'` 的前缀是空字符串：B+ 树不知道从哪个键开始找，只能全表扫描(type=ALL)。`LIKE '%user%'` 同理。

###### 4.4.7.6.2 前缀 `LIKE 'x%'` 可以走 `range`

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE user_no LIKE '000123%';
```

```text
+----+-------------+--------+-------+---------------+-------------+---------+------+------+-----------------------+
| id | select_type | table  | type  | possible_keys | key         | key_len | ref  | rows | Extra                 |
+----+-------------+--------+-------+---------------+-------------+---------+------+------+-----------------------+
|  1 | SIMPLE      | t_user | range | idx_user_no   | idx_user_no | 66      | NULL |  100 | Using index condition |
+----+-------------+--------+-------+---------------+-------------+---------+------+------+-----------------------+
```

##### 4.4.7.7 原因四：复合索引的最左前缀与范围截断

###### 4.4.7.7.1 三列全用上：`key_len=72`

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user
WHERE city = '北京'
  AND status = 4
  AND created_at >= '2025-06-01'
  AND created_at <  '2025-06-02';
```

```text
+----+-------------+--------+-------+-------------------------+---------+------+------+-----------------------+
| id | select_type | table  | type  | key                     | key_len | rows | Extra                 |
+----+-------------+--------+-------+-------------------------+---------+------+------+-----------------------+
|  1 | SIMPLE      | t_user | range | idx_city_status_created | 72      |    1 | Using index condition |
+----+-------------+--------+-------+-------------------------+---------+------+------+-----------------------+

-> Index range scan on t_user using idx_city_status_created
   over (city = '北京' AND status = 4 AND '2025-06-01' <= created_at < '2025-06-02')
   (cost=0.835 rows=1) (actual time=0.0288..0.0319 rows=1 loops=1)
```

key\_len=72, 说明三列都参与了定位，代价极低

###### 4.4.7.7.2 跳过中间列：只能定位`city`

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user IGNORE INDEX (idx_created)
WHERE city = '北京'
  AND created_at >= '2025-06-01'
  AND created_at <  '2025-06-02';
```

```text
+----+-------------+--------+------+-------------------------+---------+------+-------+-----------------------+
| id | select_type | table  | type | key                     | key_len | rows  | Extra                 |
+----+-------------+--------+------+-------------------------+---------+------+-------+-----------------------+
|  1 | SIMPLE      | t_user | ref  | idx_city_status_created | 66      | 20390 | Using index condition |
+----+-------------+--------+------+-------------------------+---------+------+-------+-----------------------+

-> Index lookup on t_user using idx_city_status_created (city = '北京'),
   with index condition: (created_at >= '2025-06-01' AND created_at < '2025-06-02')
   (cost=6596 rows=20390) (actual time=5.9..5.91 rows=27 loops=1)
```

key\_len=66,只用到了city列去定位

###### 4.4.7.7.3 范围条件截断后续列：`key_len=67`

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user IGNORE INDEX (idx_created)
WHERE city = '北京'
  AND status > 1
  AND created_at >= '2025-06-01'
  AND created_at <  '2025-06-02';
```

```text
+----+-------------+--------+-------+-------------------------+---------+------+-----------------------+
| id | select_type | table  | type  | key                     | key_len | rows | Extra                 |
+----+-------------+--------+-------+-------------------------+---------+------+-----------------------+
|  1 | SIMPLE      | t_user | range | idx_city_status_created | 67      | 1500 | Using index condition |
+----+-------------+--------+-------+-------------------------+---------+------+-----------------------+

-> Index range scan on t_user using idx_city_status_created
   over (city = '北京' AND 1 < status)
   (cost=770 rows=1500) (actual time=0.674..0.676 rows=3 loops=1)
```

`status > 1` 是范围条件，`key_len` 停在 67（`city+status`），`created_at` 不能继续用于定位。**等值列在前、范围列在后**。

###### 4.4.7.7.4 最左列缺失：`status`单独查

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT *
FROM t_user IGNORE INDEX (idx_status, idx_created, idx_created_date)
WHERE status = 4;
```

```text
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
| id | select_type | table  | type | possible_keys | key  | key_len | ref  | rows   | filtered | Extra       |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
|  1 | SIMPLE      | t_user | ALL  | NULL          | NULL | NULL    | NULL | 227856 |    25.00 | Using where |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
```

不符合最左前缀，没有走索引，type=ALL全表扫描了

**覆盖索引：**

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT id, city, status
FROM t_user IGNORE INDEX (idx_status, idx_created, idx_created_date)
WHERE status = 4;
```

```text
+----+-------------+--------+-------+-------------------------+---------+------+--------+--------------------------+
| id | select_type | table  | type  | key                     | key_len | rows   | Extra                    |
+----+-------------+--------+-------+-------------------------+---------+------+--------+--------------------------+
|  1 | SIMPLE      | t_user | index | idx_city_status_created | 72      | 227856 | Using where; Using index |
+----+-------------+--------+-------+-------------------------+---------+------+--------+--------------------------+
```

`type=index` 是**全索引扫描**，不是“定位”。它仍然要扫整棵索引（估算 227,856 行），只是不需要回表，所以比全表扫描便宜；但这不是“用上了最左前缀”，**不要把 `Using index` 误读成“索引生效”**。

##### 4.4.7.8 原因五：`OR`与索引合并

###### 4.4.7.8.1 两边都有索引，也不一定走 `index_merge`

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE city = '北京' OR status = 4;

EXPLAIN ANALYZE
SELECT * FROM t_user WHERE city = '北京' OR status = 4;
```

```text
+----+-------------+--------+------+------------------------------------+------+---------+------+--------+----------+-------------+
| id | select_type | table  | type | possible_keys                      | key  | key_len | ref  | rows   | filtered | Extra       |
+----+-------------+--------+------+------------------------------------+------+---------+------+--------+----------+-------------+
|  1 | SIMPLE      | t_user | ALL  | idx_city_status_created,idx_status | NULL | NULL    | NULL | 227856 |    28.95 | Using where |
+----+-------------+--------+------+------------------------------------+------+---------+------+--------+----------+-------------+

-> Filter: ((t_user.city = '北京') or (t_user.`status` = 4))
   (cost=25162 rows=65958) (actual time=0.0839..187 rows=19500 loops=1)
    -> Table scan on t_user
       (cost=25162 rows=227856) (actual time=0.0808..161 rows=200000 loops=1)
```

两边都有索引，但优化器算完 `index_merge` 的并集代价后，认为全表扫描更便宜，于是 `key=NULL`。这不是“OR 一定失效”，而是“这个并集不值得合并”。

###### 4.4.7.8.2 一边选择性极高时，`index_merge` 会出现

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE city = '北京' OR user_no = '00012345';

EXPLAIN ANALYZE
SELECT * FROM t_user WHERE city = '北京' OR user_no = '00012345';
```

```text
+----+-------------+--------+-------------+-------------------------------------+-------------------------------------+---------+------+-------+--------------------------------------------------------------------+
| id | select_type | table  | type        | possible_keys                       | key                                 | key_len | ref  | rows  | Extra                                                              |
+----+-------------+--------+-------------+-------------------------------------+-------------------------------------+---------+------+-------+--------------------------------------------------------------------+
|  1 | SIMPLE      | t_user | index_merge | idx_user_no,idx_city_status_created | idx_city_status_created,idx_user_no | 66,66   | NULL | 20391 | Using sort_union(idx_city_status_created,idx_user_no); Using where |
+----+-------------+--------+-------------+-------------------------------------+-------------------------------------+---------+------+-------+--------------------------------------------------------------------+

-> Filter: ((t_user.city = '北京') or (t_user.user_no = '00012345'))
   (cost=23695 rows=20391) (actual time=12.6..106 rows=10001 loops=1)
    -> Sort-deduplicate by row ID
        -> Index range scan on t_user using idx_city_status_created over (city = '北京')
        -> Index range scan on t_user using idx_user_no over (user_no = '00012345')
```

`index_merge` 先分别扫两个索引，再按主键去重合并。它适合“各分支都能独立定位、并集不太大”的场景，因为如果索引命中高，回表可能会产生大量的随机I/O。
把同一个查询的 `index_merge` 关掉，就能看到全表扫描的代价：

```sql
SET SESSION optimizer_switch = 'index_merge=off';

EXPLAIN ANALYZE
SELECT * FROM t_user WHERE city = '北京' OR user_no = '00012345';

SET SESSION optimizer_switch = 'index_merge=on';
```

```text
-> Filter: ((t_user.city = '北京') or (t_user.user_no = '00012345'))
   (cost=26002 rows=11993) (actual time=0.0849..713 rows=10001 loops=1)
    -> Table scan on t_user
       (cost=26002 rows=227856) (actual time=0.0817..681 rows=200000 loops=1)
```

同一个查询：`index_merge` 106ms，关闭后全表 713ms。代价差 6 倍，这就是优化器在“能用”时为什么愿意多维护一条合并路径。

###### 4.4.7.8.3 一边不可索引，整体退回全表

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user
WHERE city = '北京' OR bio LIKE '%lorem%';
```

```text
+----+-------------+--------+------+-------------------------+------+---------+------+--------+----------+-------------+
| id | select_type | table  | type | possible_keys           | key  | key_len | ref  | rows   | filtered | Extra       |
+----+-------------+--------+------+-------------------------+------+---------+------+--------+----------+-------------+
|  1 | SIMPLE      | t_user | ALL  | idx_city_status_created | NULL | NULL    | NULL | 227856 |    15.79 | Using where |
+----+-------------+--------+------+-------------------------+------+---------+------+--------+----------+-------------+
```

`bio` 没有索引，`OR` 的另一半无法独立定位，整体只能全表扫描。**`OR` 想走索引合并，每个分支都必须能独立用索引。**

##### 4.4.7.9 原因六：优化器主动放弃（成本问题）

###### 4.4.7.9.1 80% 的行也走索引：`status = 0`

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE status = 0;

EXPLAIN FORMAT=TRADITIONAL
SELECT id FROM t_user WHERE status = 0;
```

```text
+----+-------------+--------+------+---------------+------------+---------+-------+--------+-------+
| id | select_type | table  | type | possible_keys | key        | key_len | ref   | rows   | Extra |
+----+-------------+--------+------+---------------+------------+---------+-------+--------+-------+
|  1 | SIMPLE      | t_user | ref  | idx_status    | idx_status | 1       | const | 113928 | NULL  |
+----+-------------+--------+------+---------------+------------+---------+-------+--------+-------+

+----+-------------+--------+------+------------------------------------+------------+---------+-------+--------+-------------+
| id | select_type | table  | type | possible_keys                      | key        | key_len | ref   | rows   | Extra       |
+----+-------------+--------+------+------------------------------------+------------+---------+-------+--------+-------------+
|  1 | SIMPLE      | t_user | ref  | idx_city_status_created,idx_status | idx_status | 1       | const | 113928 | Using index |
+----+-------------+--------+------+------------------------------------+------------+---------+-------+--------+-------------+
```

`status=0` 占 80%，优化器仍然选了 `idx_status`。原因见 3.3 的 trace：它估算 `ref` 代价 17,238，低于全表扫描 25,146。**“选择性差就一定全表扫描”是伪规律**，是否走索引取决于表宽、行宽、缓存、索引覆盖、回表代价。

但投影不同，代价差很多：

```text
SELECT *  WHERE status = 0  →  actual 268ms（回表 160,000 次）
SELECT id WHERE status = 0  →  actual 86ms（覆盖索引，不回表）
```

同一个谓词，`SELECT *` 比覆盖查询慢 3 倍。索引没有“失效”，是回表把收益吃掉了。

###### 4.4.7.9.2 95% 的行：`status <> 4` 全表扫描

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE status <> 4;

EXPLAIN ANALYZE
SELECT * FROM t_user WHERE status <> 4;

EXPLAIN ANALYZE
SELECT * FROM t_user FORCE INDEX (idx_status) WHERE status <> 4;
```

```text
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
| id | select_type | table  | type | possible_keys | key  | key_len | ref  | rows   | filtered | Extra       |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
|  1 | SIMPLE      | t_user | ALL  | idx_status    | NULL | NULL    | NULL | 227856 |    50.00 | Using where |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+

-> Filter: (t_user.`status` <> 4)
   (cost=25112 rows=113929) (actual time=0.0721..122 rows=190000 loops=1)
    -> Table scan on t_user
       (actual time=0.0704..105 rows=200000 loops=1)

-> Index range scan on t_user using idx_status
   over (status < 4) OR (4 < status)
   (cost=1.41 rows=2) (actual time=0.0436..499 rows=190000 loops=1)
```

优化器估算索引范围代价高于全表扫描，选择 `ALL`。强制走索引后反而 499ms，比全表 122ms 慢 4 倍——**`FORCE INDEX` 不是修复，是关闭优化器。**

###### 4.4.7.9.3 估算失真：`age BETWEEN 18 AND 30`

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE age BETWEEN 18 AND 30;

EXPLAIN ANALYZE
SELECT * FROM t_user WHERE age BETWEEN 18 AND 30;

EXPLAIN ANALYZE
SELECT * FROM t_user FORCE INDEX (idx_age) WHERE age BETWEEN 18 AND 30;
```

```text
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
| id | select_type | table  | type | possible_keys | key  | key_len | ref  | rows   | filtered | Extra       |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
|  1 | SIMPLE      | t_user | ALL  | idx_age       | NULL | NULL    | NULL | 227856 |    39.57 | Using where |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+

-> Filter: (t_user.age between 18 and 30)
   (cost=25143 rows=90170) (actual time=0.0773..145 rows=43420 loops=1)
    -> Table scan on t_user
       (actual time=0.0751..135 rows=200000 loops=1)

-> Index range scan on t_user using idx_age
   over (18 <= age <= 30)
   (cost=0.71 rows=1) (actual time=0.0296..94 rows=43420 loops=1)
```

这次全表 145ms，强制索引 94ms，索引其实更快。注意 `EXPLAIN` 对这条强制索引的 `rows` 估算只有 **1**，而实际返回 43,420 行，相差三个数量级——这也说明 `rows` 只能当参考，不能当实际行数。导致优化器放弃索引的具体估算细节会随统计信息变化；`ANALYZE TABLE`、直方图或更稳定的统计信息可能修正这类问题。在修正之前，`FORCE INDEX` 只能在确认收益后作为临时手段，不能当默认方案。

###### 4.4.7.9.4 `!=` / `NOT IN` / `IS NULL` 不是“语法性失效”

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE status != 0;

EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user FORCE INDEX (idx_status) WHERE status != 0;

EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE remark IS NULL;

EXPLAIN FORMAT=TRADITIONAL
SELECT * FROM t_user WHERE remark IS NOT NULL;
```

```text
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
| id | select_type | table  | type | possible_keys | key  | key_len | ref  | rows   | filtered | Extra       |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
|  1 | SIMPLE      | t_user | ALL  | idx_status    | NULL | NULL    | NULL | 227856 |    36.35 | Using where |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+

+----+-------------+--------+-------+---------------+------------+---------+------+------+-----------------------+
| id | select_type | table  | type  | possible_keys | key        | key_len | ref  | rows | Extra                 |
+----+-------------+--------+-------+---------------+------------+---------+------+------+-----------------------+
|  1 | SIMPLE      | t_user | range | idx_status    | idx_status | 1       | NULL |    2 | Using index condition |
+----+-------------+--------+-------+---------------+------------+---------+------+------+-----------------------+

+----+-------------+--------+------+---------------+------------+---------+-------+--------+-----------------------+
| id | select_type | table  | type | possible_keys | key        | key_len | ref   | rows   | Extra                 |
+----+-------------+--------+------+---------------+------------+---------+-------+--------+-----------------------+
|  1 | SIMPLE      | t_user | ref  | idx_remark    | idx_remark | 259     | const | 113928 | Using index condition |
+----+-------------+--------+------+---------------+------------+---------+-------+--------+-----------------------+

+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
| id | select_type | table  | type | possible_keys | key  | key_len | ref  | rows   | filtered | Extra       |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
|  1 | SIMPLE      | t_user | ALL  | idx_remark    | NULL | NULL    | NULL | 227856 |    34.25 | Using where |
+----+-------------+--------+------+---------------+------+---------+------+--------+----------+-------------+
```

三个结论：

- `status != 0` 默认全表扫（40,000 行，20%），但 `FORCE INDEX` 明确走了 `range`，说明语法上可索引，只是成本否决；这次强制索引 88.7ms，全表 102ms，差距不大。
- `remark IS NULL` 走了 `ref`，`key_len=259`，140,000 行也用了索引；`IS NOT NULL` 反而全表扫（60,000 行，30%），同样是成本选择。**`IS NULL` 不是索引杀手。**
- `NOT IN` 与 `!=` 类似，不要用“写了就不走索引”来记忆，应该看 `possible_keys`、`SHOW WARNINGS` 和成本。

##### 4.4.7.10 原因七：`ORDER BY`与索引顺序

###### 4.4.7.10.1 排序字段与索引顺序一致，才不需要 filesort

> filesort:无法利用索引的顺序进行排序，进而在server层排序

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT id FROM t_user
WHERE city = '北京' AND status = 4
ORDER BY created_at
LIMIT 10;
```

```text
+----+-------------+--------+------+-------------------------+---------+------+-------------+------+-------------+
| id | select_type | table  | type | key                     | key_len | ref         | rows | Extra       |
+----+-------------+--------+------+-------------------------+---------+------+-------------+------+-------------+
|  1 | SIMPLE      | t_user | ref  | idx_city_status_created | 67      | const,const |  500 | Using index |
+----+-------------+--------+------+-------------------------+---------+------+-------------+------+-------------+
```

`city`、`status` 都是等值，索引在 `(city,status)` 固定后天然按 `created_at` 有序，所以不需要排序，`Extra` 只有 `Using index`（覆盖索引）。

###### 4.4.7.10.2 排序方向不一致，触发 filesort

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT id FROM t_user
ORDER BY city ASC, status DESC
LIMIT 10;
```

```text
+----+-------------+--------+-------+-------------------------+---------+------+--------+-----------------------------+
| id | select_type | table  | type  | key                     | key_len | ref  | rows   | Extra                       |
+----+-------------+--------+-------+-------------------------+---------+------+--------+-----------------------------+
|  1 | SIMPLE      | t_user | index | idx_city_status_created | 72      | NULL | 227856 | Using index; Using filesort |
+----+-------------+--------+-------+-------------------------+---------+------+--------+-----------------------------+
```

索引是 `(city ASC, status ASC)`，查询要 `city ASC, status DESC`，方向不一致，只能 filesort。**MySQL 8.0+ 支持降序索引，但是一般也不会用：**

```sql
ALTER TABLE t_user
  ADD INDEX idx_city_status_desc (city, status DESC);

EXPLAIN FORMAT=TRADITIONAL
SELECT id FROM t_user
ORDER BY city ASC, status DESC
LIMIT 10;
```

```text
+----+-------------+--------+-------+----------------------+---------+------+------+-------------+
| id | select_type | table  | type  | key                  | key_len | ref  | rows | Extra       |
+----+-------------+--------+-------+----------------------+---------+------+------+-------------+
|  1 | SIMPLE      | t_user | index | idx_city_status_desc | 67      | NULL |   10 | Using index |
+----+-------------+--------+-------+----------------------+---------+------+------+-------------+
```

降序索引让 `city ASC, status DESC` 与索引顺序一致，`filesort` 消失。注意：降序索引是 8.0+ 特性，5.7 不支持；而且它会增加一个索引的维护成本，只有在确实需要这个排序时才建。验证完把它删掉，避免影响后续实验的优化器选择：

```sql
ALTER TABLE t_user DROP INDEX idx_city_status_desc;
```

另外，如果是：

```sql
EXPLAIN FORMAT=TRADITIONAL
SELECT id FROM t_user
ORDER BY city DESC, status DESC
LIMIT 10;
```

**也不会filesort**,Extra中会有`Backward index scan; Using index`,`Backward index scan`是反向索引

##### 4.4.7.11 总结

| 类型        | 本质            | 典型现象                                                      | 代表原因                                |
| --------- | ------------- | --------------------------------------------------------- | ----------------------------------- |
| A. 语义上不可用 | 谓词破坏了索引的有序性   | `possible_keys` 为空；或 `key=NULL` 且 `SHOW WARNINGS` 出现 1739 | 列上函数、隐式类型转换、`LIKE '%x'`、字符集/排序规则不一致 |
| B. 只用了前缀  | 索引能用，但只能定位一部分 | `key_len` 小于预期，`Using index condition`                    | 最左前缀缺失、范围条件截断后续列、`OR`、排序方向不匹配       |
| C. 能用但没选  | 优化器基于成本放弃     | `possible_keys` 有值、`key=NULL`，且没有 1739 警告                 | 选择性差、回表太贵、统计信息失真、覆盖索引更便宜            |

<br />

<br />
