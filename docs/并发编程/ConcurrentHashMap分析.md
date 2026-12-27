# ConcurrentHashMap分析
## 一、前言
KV结构的容器，在实际项目中经常使用，比如我们需要将一些配置在应用启动的时候就加载进内存中，一般会用KV数据结构的作为容器。
在Java中


## 二、存储结构
![存储结构](../picture/并发编程/ConcurrentHashMap分析/ConcurrentHashMap%20数据结构图.png)
基本的存储结构如上图所示，以下对`Node`中的hash做下解释：
`Node`中的`hash`是经过`spread`计算的值：
```java
//h是key.hashCode()
static final int spread(int h) {
    return (h ^ (h >>> 16)) & HASH_BITS;
}
```
`spread`的注释翻译如下：
> 将 HashCode 的高位信息通过异或（XOR）操作扩散到低位，同时将最高位强制设置为 0。
> 由于哈希表使用 2 的幂次方掩码（Power-of-two masking）计算数组下标，因此，如果一组 HashCode 仅在当前掩码所覆盖范围之外的高位上存在差异，那么它们最终计算出来的数组下标就始终相同，也就必然发生哈希冲突。
> 一个典型的例子是：在容量较小的哈希表中，使用一组连续整数对应的 Float 类型对象作为 Key 时，就可能出现这种情况。
> 因此，我们需要对 HashCode 进行一次转换，将高位的信息向低位扩散。
> 这种位扩散操作需要在执行速度、实际收益和位扩散效果之间进行权衡。
> 由于很多常见场景下，Key 的 HashCode 本身已经具有较好的分布性（因此并不需要额外的扰动），而且我们还使用红黑树来处理桶中大量的哈希冲突，所以这里只采用成本最低的方式，将 HashCode 的部分高位右移后与原值进行异或。
> 这样做既能减少由哈希计算方式导致的系统性冲突，也能让原本因为数组容量限制而无法参与下标计算的最高位信息，影响最终的数组下标。

然后关注数组下标计算方式：`(n - 1) & hash`, 这里的`n`是`table`的长度。（注：数组长度是2的幂次方，是符合这里的逻辑的）
文档注释中提出的问题换个表达就是：`n-1`作为`hash`的掩码，在计算`table`的`index`的时候，相当于是取`hash`的低位，那其实会增大Hash冲突的概率。
对于该问题的解决，就是`spread`本身———— **HashCode的部分高位右移后与原值进行异或**，就是`h ^ (h >>> 16)`。 
为什么是右移16位？因为本身`int`类型的数据是`32bit`,所以可以分`高16位`和`低16位`, 右移16位再和原值异或，完美诠释了将高位信息扩散到低位的说法。

以下是GPT大人给的学习例子：
```text
数组长度 n： 0001 0000 （16）

掩码 n - 1：0000 1111 （15）
```
假设两个hashCode：
```text
h1 = 0000 0000 0000 0001 0000 0000 0000 0101
h2 = 0000 0000 0000 0010 0000 0000 0000 0101
```
不经过`spread`直接计算数组下标：
```text
h1   = 0000 0000 0000 0001 0000 0000 0000 0101
mask = 0000 0000 0000 0000 0000 0000 0000 1111
------------------------------------------------ &
index1 = 0000 0000 0000 0000 0000 0000 0000 0101

h2   = 0000 0000 0000 0010 0000 0000 0000 0101
mask = 0000 0000 0000 0000 0000 0000 0000 1111
------------------------------------------------ &
index2 = 0000 0000 0000 0000 0000 0000 0000 0101
```
其结果都是5，事实是只要低4位相同，都会发生碰撞，这是因为高位的差异信息丢失所致。
经过`spread`之后的计算：
```text
h1       = 0000 0000 0000 0001 0000 0000 0000 0101
h1 >>>16 = 0000 0000 0000 0000 0000 0000 0000 0001
------------------------------------------------ XOR
result1  = 0000 0000 0000 0001 0000 0000 0000 0100

h2       = 0000 0000 0000 0010 0000 0000 0000 0101
h2 >>>16 = 0000 0000 0000 0000 0000 0000 0000 0010
------------------------------------------------ XOR
result2  = 0000 0000 0000 0010 0000 0000 0000 0111
```
发现不会冲突

对`& HASH_BITS`的解释：
```text
原始结果：
1111 0000 0000 0000 0000 0000 0000 0001

HASH_BITS：
0111 1111 1111 1111 1111 1111 1111 1111
------------------------------------------------ &
最终结果：
0111 0000 0000 0000 0000 0000 0000 0001
```
会将符号位强制置为0，这是为了后续在做特殊节点判断的时候，有利于计算。

## 三、`put`存的逻辑

```java
public V put(K key, V value) {
    return putVal(key, value, false);
}
```

关键的方法是`putVal`，应该带着以下问题去看：
1. key 或 value 是否为 null。
2. table 是否初始化。
3. 当前桶是否为空。
4. 当前桶是否正在扩容。
5. 当前桶是否是链表。
6. 当前桶是否是红黑树。
7. key 是否已经存在，需要更新旧值。
8. 是否需要增加元素计数、触发扩容。
```java
final V putVal(K key, V value, boolean onlyIfAbsent) {  //onlyIfAbsent:是否只在key不存在时插入，一般的流程是false

    static final int MOVED = -1;

    /**
     * The bin count threshold for using a tree rather than list for a
     * bin.  Bins are converted to trees when adding an element to a
     * bin with at least this many nodes. The value must be greater
     * than 2, and should be at least 8 to mesh with assumptions in
     * tree removal about conversion back to plain bins upon
     * shrinkage.
     
     一个 bin（哈希桶）从使用链表存储转换为使用红黑树存储时所采用的节点数量阈值。
     当向一个哈希桶中添加元素时，如果该桶中已经至少存在这么多个节点，那么该哈希桶就会被转换为红黑树。
     这个值必须大于 2，并且最好设置为至少 8。这样才能与红黑树节点删除操作中的相关假设保持一致，即当哈希桶中的节点数量减少时，可以将红黑树重新转换为普通链表。
     */
    static final int TREEIFY_THRESHOLD = 8;


    //key和value不可以为null，主要是null在表达上不清晰，回答不了“存的是null还是说不存在”
    if (key == null || value == null) throw new NullPointerException();
    int hash = spread(key.hashCode()); //扰动原始hashCode（高位信息参与到低位上，并且要保证扰动后的值不为负数，在存储结构中有解释）
    int binCount = 0;
    for (Node<K,V>[] tab = table;;) {
        Node<K,V> f; int n, i, fh; K fk; V fv;
        if (tab == null || (n = tab.length) == 0) //判断table是否需要初始化
            //初始化数组，第一次put的时候会触发（懒加载）
            tab = initTable();
        else if ((f = tabAt(tab, i = (n - 1) & hash)) == null) { //判断是不是空桶
                                                                 //桶下标的计算：i = (n - 1) & hash
            if (casTabAt(tab, i, null, new Node<K,V>(hash, key, value))) //以CAS的方式进行插入
                break;                   // no lock when adding to empty bin
        }
        else if ((fh = f.hash) == MOVED) //判断是不是正在扩容，MOVED是在addCount()中打上的
            tab = helpTransfer(tab, f); //让当前线程有机会参与协作扩容
        else if (onlyIfAbsent // check first node without acquiring lock
                && fh == hash
                && ((fk = f.key) == key || (fk != null && key.equals(fk)))
                && (fv = f.val) != null)
            return fv;
        else {
            V oldVal = null;
            synchronized (f) { //锁桶中的Node头节点
                if (tabAt(tab, i) == f) { //锁之后再判断一次（二次检查），避免Node变化，比如发生了扩容，当前桶中的Node节点可能发生变化
                                          //二次线程防止的是：线程 A 读取桶头之后、获得锁之前，桶头已经被其他线程改变。
                                          //线程A第一次拿锁f没拿到，锁f被其他线程释放后线程A拿到锁f，此时桶中的Node节点可能发生变化
                    if (fh >= 0) { //fh存的是f.hash，值的情况如下：
                                   //>= 0，普通数据节点，当前桶按链表处理
                                   //-1，MOVED，正在扩容
                                   //-2，TREEBIN，红黑树桶
                                   //-3，RESERVED，保留节点类型
                        binCount = 1;
                        for (Node<K,V> e = f;; ++binCount) { //从表头开始遍历
                                                             //binCount:这个变量用来记录链表遍历的节点数量，后面还会用于判断是否需要树化
                            K ek;
                            //如果是找到了相同key，根据onlyIfAbsent的情况修改之后退出
                            if (e.hash == hash && //hash对比，不一致就没必要继续对比了
                                    ((ek = e.key) == key || //hash相同就继续对比key（hash相同不一定key就相同）
                                                            //key的引用相同，说明key一致
                                            (ek != null && key.equals(ek)))) {  //如果key的引用不一致，但是考虑以下情况，还是需要对key的字面量进行对比
                                                                                //map.put(new String("Java"), 100);
                                                                                //map.put(new String("Java"), 200);
                                oldVal = e.val; //保存旧值，ConcurrentHashMap.put() 的返回值就是之前的 value。
                                if (!onlyIfAbsent) //onlyIfAbsent控制是否可以覆盖旧值，
                                                   //onlyIfAbsent == false的话，就可以覆盖
                                    e.val = value;
                                break;
                            }

                            //如果是到桶内链表尾部了，新元素插入尾部之后退出
                            Node<K,V> pred = e;
                            if ((e = e.next) == null) {
                                //内部就是一个尾插法
                                pred.next = new Node<K,V>(hash, key, value);
                                break;
                            }
                        }
                    }
                    else if (f instanceof TreeBin) { //红黑树处理
                        Node<K,V> p;
                        binCount = 2;
                        if ((p = ((TreeBin<K,V>)f).putTreeVal(hash, key,
                                value)) != null) {
                            oldVal = p.val;
                            if (!onlyIfAbsent)
                                p.val = value;
                        }
                    }
                    else if (f instanceof ReservationNode) //这个和computeIfAbsent有关系，先不管
                        throw new IllegalStateException("Recursive update");
                }
            }
            if (binCount != 0) { //桶中元素不为0
                if (binCount >= TREEIFY_THRESHOLD) //判断下是否大于等于树化阈值
                    treeifyBin(tab, i);  //树化操作
                if (oldVal != null) 
                    return oldVal;
                break;
            }
        }
    }
    //1. 将 ConcurrentHashMap 中的元素总数增加 1。（如果只是更新，则不会走到这步，因为oldVal != null 会被return）
    //2. 检查是否达到扩容条件，如果需要扩容，就触发扩容流程。
    addCount(1L, binCount);
    return null;
}
```

对`initTable`的展开：
```java

/**
 * Table initialization and resizing control.  When negative, the
 * table is being initialized or resized: -1 for initialization,
 * else -(1 + the number of active resizing threads).  Otherwise,
 * when table is null, holds the initial table size to use upon
 * creation, or 0 for default. After initialization, holds the
 * next element count value upon which to resize the table.
 
 表的初始化和扩容控制。

 当该值为负数时，表示哈希表正在进行初始化或扩容操作：
 - -1：表示正在进行初始化。
 - 其他负数：表示正在进行扩容，数值为 -(1 + 当前正在参与扩容的线程数量)。
 当该值为非负数时：
 - 如果 table 为 null，则表示哈希表初始化时使用的初始容量；如果为 0，则表示使用默认初始容量。
 - 如果哈希表已经初始化完成，则表示下一次触发扩容的元素数量阈值。
 */
private transient volatile int sizeCtl;

/**
 * Initializes table, using the size recorded in sizeCtl.
 */
private final Node<K,V>[] initTable() {
    Node<K,V>[] tab; int sc;
    while ((tab = table) == null || tab.length == 0) {
        if ((sc = sizeCtl) < 0) //为负，说明有线程已经在修改了
            Thread.yield(); //lost initialization race; just spin
                            //Thread.yield() 只是向调度器表达让出执行权的意愿，不保证一定发生线程切换。
        else if (U.compareAndSetInt(this, SIZECTL, sc, -1)) { // SIZECTL:sizeCtl 字段在对象内存中的偏移量， sc：期望当前字段的值，-1:希望更新成的目标值
                                                             //成功改成-1，说明当前线程可以进来修改
            try {
                if ((tab = table) == null || tab.length == 0) {
                    int n = (sc > 0) ? sc : DEFAULT_CAPACITY;
                    @SuppressWarnings("unchecked")
                    Node<K,V>[] nt = (Node<K,V>[])new Node<?,?>[n];
                    table = tab = nt;
                    sc = n - (n >>> 2); // 16 - （16 / 4) = 12, 也就是16 x 0.75 = 12, 0.75是负载阈值
                }
            } finally {
                sizeCtl = sc; //最终sizeCtl是这个经过负载因子计算得到的
            }
            break;
        }
    }
    return tab;
}
```

对`tabAt`的展开：
```java

//数组第一个元素的内存起始偏移量。
private static final int ABASE;

//数组下标转换为内存偏移量时需要左移的位数。
private static final int ASHIFT;

static {
    ABASE = U.arrayBaseOffset(Node[].class); //指定数组类型中，第一个元素相对于数组对象起始位置的内存偏移量
    int scale = U.arrayIndexScale(Node[].class); //arrayIndexScale() 返回数组中相邻两个元素之间的内存间隔，也就是数组元素的步长（字节数）
    if ((scale & (scale - 1)) != 0)
        throw new ExceptionInInitializerError("array index scale not a power of two");
    ASHIFT = 31 - Integer.numberOfLeadingZeros(scale);   //计算一个 int 类型整数的二进制表示中，最高有效位之前有多少个连续的 0。
}

@SuppressWarnings("unchecked") //告诉编译器：这里存在未经检查的泛型类型转换，忽略对应的 unchecked 警告。
static final <K,V> Node<K,V> tabAt(Node<K,V>[] tab, int i) {
    //通过Unsafe的方式去tab[i]
    //Acquire语义：当前线程在这次 Acquire 读取之后的内存操作，不能随意重排到这次读取之前
    return (Node<K,V>)U.getObjectAcquire(tab, ((long)i << ASHIFT) + ABASE);
}
```

对`helpTransfer`展开：
```java

/**
 * The bit shift for recording size stamp in sizeCtl.
 * 在 sizeCtl 中，用于记录扩容标识（size stamp）的位移量。
 */
private static final int RESIZE_STAMP_SHIFT = 32 - RESIZE_STAMP_BITS;

/**
 * The number of bits used for generation stamp in sizeCtl.
 * Must be at least 6 for 32bit arrays.
 * 在 sizeCtl 中，用于生成扩容标识（generation stamp）的位数。对于 32 位数组，该值必须至少为 6。
 */
private static final int RESIZE_STAMP_BITS = 16;

/**
 * The maximum number of threads that can help resize.
 * Must fit in 32 - RESIZE_STAMP_BITS bits.
 * 允许参与扩容的最大线程数量。该值必须能够容纳在 32 - RESIZE_STAMP_BITS 位的空间内。
 */
private static final int MAX_RESIZERS = (1 << (32 - RESIZE_STAMP_BITS)) - 1;

/**
 * Helps transfer if a resize is in progress.
 * JDK 8 的 ConcurrentHashMap 扩容不是单线程独自完成的，其他线程在合适的时机也可以参与。
 */
final Node<K,V>[] helpTransfer(Node<K,V>[] tab, Node<K,V> f) {
    Node<K,V>[] nextTab; int sc;
    if (tab != null //如果tab不为null，说明没有迁移走
                    //tab是当前正在扩容的旧数组
            && (f instanceof ForwardingNode) //判断当前桶内节点状态是不是正在迁移，当前桶的头节点是转发节点
            && (nextTab = ((ForwardingNode<K,V>)f).nextTable) != null) { //nextTab指向新的数组
        
        int rs = resizeStamp(tab.length) << RESIZE_STAMP_SHIFT;  //根据旧数组容量生成一个扩容标识
        
        while (nextTab == nextTable  //再校验下扩容节点有没有变化
                && table == tab  //校验整个hash表有没有变化
                && (sc = sizeCtl) < 0) { //sizeCtl
                                         //0	    尚未初始化，使用默认容量
                                         //正数	    初始化后的扩容阈值，或初始化容量控制值
                                         //-1	    正在初始化
                                         //其他负数	正在扩容，包含扩容标识和参与线程数信息
            
            //判断是否还有必要加入扩容
            if (sc == rs + MAX_RESIZERS  //扩容参与线程数量编码部分所允许的最大值
                    || sc == rs + 1      //它表示扩容已经进入收尾阶段，不再接受新的协助线程。
                    || transferIndex <= 0) //说明迁移任务已经领取完了
                break;
            if (U.compareAndSetInt(this, SIZECTL, sc, sc + 1)) { //注册迁移线程，CAS抢占式
                transfer(tab, nextTab); //在 transfer() 中，线程会通过 CAS 竞争修改 transferIndex，领取一段待迁移区间。
                break;
            }
        }
        return nextTab;
    }
    return table;
}

/**
 * Returns the stamp bits for resizing a table of size n.
 * Must be negative when shifted left by RESIZE_STAMP_SHIFT.
 */
static final int resizeStamp(int n) {
    return Integer.numberOfLeadingZeros(n) | (1 << (RESIZE_STAMP_BITS - 1));
}
```

对`transfer`进行展开：
```java

/** Number of CPUS, to place bounds on some sizings */
static final int NCPU = Runtime.getRuntime().availableProcessors();

/**
 * Minimum number of rebinnings per transfer step. Ranges are
 * subdivided to allow multiple resizer threads.  This value
 * serves as a lower bound to avoid resizers encountering
 * excessive memory contention.  The value should be at least
 * DEFAULT_CAPACITY.
 * 每次数据迁移（transfer）步骤中，重新分配（rebinding）的最小数量。
 * 将迁移范围划分为多个子范围，以便允许多个扩容线程同时参与迁移。
 * 该值作为一个下限，用于避免扩容线程之间发生过度的内存竞争。
 * 这个值至少应为 DEFAULT_CAPACITY（默认容量）。
 */
private static final int MIN_TRANSFER_STRIDE = 16;

/**
 * Moves and/or copies the nodes in each bin to new table. See
 * above for explanation.
 */
private final void transfer(Node<K,V>[] tab, Node<K,V>[] nextTab) {
    
    //n是旧数组长度
    int n = tab.length,
            stride; //每个线程一次领取多少个bin，控制每次领取的迁移区间大小
    
    //n >>> 3 ----> n / 8
    if ((stride = (NCPU > 1) ? (n >>> 3) / NCPU : n) < MIN_TRANSFER_STRIDE)
        stride = MIN_TRANSFER_STRIDE; // subdivide range
    
    //初始化新table
    if (nextTab == null) {            // initiating
        try {
            @SuppressWarnings("unchecked")
            Node<K,V>[] nt = (Node<K,V>[])new Node<?,?>[n << 1]; //n<<2 就是 nx2, 也就是说：每次扩容都是x2，table的长度是2的幂
            nextTab = nt;
        } catch (Throwable ex) {      // try to cope with OOME
            sizeCtl = Integer.MAX_VALUE;
            return;
        }
        //新table
        nextTable = nextTab;
        //待迁移的桶数量 = 旧table的长度
        transferIndex = n;
    }
    //新数组长度
    int nextn = nextTab.length;
    //创建ForwardingNode,内部会调用super(MOVED, null, null); 这也是hash = MOVED的由来
    //hash = MOVED也是在告诉其他线程，当前bin内已经迁移
    ForwardingNode<K,V> fwd = new ForwardingNode<K,V>(nextTab);
    
    //是否需要继续推进当前线程的 bin 处理位置，或领取新的区间
    boolean advance = true;
    boolean finishing = false; // to ensure sweep before committing nextTab
    for (int i = 0, bound = 0;;) {
        Node<K,V> f; int fh;
        while (advance) {
            int nextIndex, nextBound;
            if (--i >= bound || finishing)
                advance = false;
            else if ((nextIndex = transferIndex) <= 0) { //说明已经扩容完毕了
                i = -1;
                advance = false;
            }
            else if (U.compareAndSetInt
                    (this, TRANSFERINDEX, nextIndex,
                            nextBound = (nextIndex > stride ?
                                    nextIndex - stride : 0))) {
                bound = nextBound;
                i = nextIndex - 1;
                advance = false;
            }
        }
        if (i < 0 || i >= n || i + n >= nextn) {
            int sc;
            if (finishing) {
                nextTable = null;
                table = nextTab;
                sizeCtl = (n << 1) - (n >>> 1);
                return;
            }
            if (U.compareAndSetInt(this, SIZECTL, sc = sizeCtl, sc - 1)) {
                if ((sc - 2) != resizeStamp(n) << RESIZE_STAMP_SHIFT)
                    return;
                finishing = advance = true;
                i = n; // recheck before commit
            }
        }
        else if ((f = tabAt(tab, i)) == null)
            advance = casTabAt(tab, i, null, fwd);
        else if ((fh = f.hash) == MOVED)
            advance = true; // already processed
        else {
            synchronized (f) {
                if (tabAt(tab, i) == f) {
                    Node<K,V> ln, hn;
                    if (fh >= 0) {
                        int runBit = fh & n;
                        Node<K,V> lastRun = f;
                        for (Node<K,V> p = f.next; p != null; p = p.next) {
                            int b = p.hash & n;
                            if (b != runBit) {
                                runBit = b;
                                lastRun = p;
                            }
                        }
                        if (runBit == 0) {
                            ln = lastRun;
                            hn = null;
                        }
                        else {
                            hn = lastRun;
                            ln = null;
                        }
                        for (Node<K,V> p = f; p != lastRun; p = p.next) {
                            int ph = p.hash; K pk = p.key; V pv = p.val;
                            if ((ph & n) == 0)
                                ln = new Node<K,V>(ph, pk, pv, ln);
                            else
                                hn = new Node<K,V>(ph, pk, pv, hn);
                        }
                        setTabAt(nextTab, i, ln);
                        setTabAt(nextTab, i + n, hn);
                        setTabAt(tab, i, fwd);
                        advance = true;
                    }
                    else if (f instanceof TreeBin) {
                        TreeBin<K,V> t = (TreeBin<K,V>)f;
                        TreeNode<K,V> lo = null, loTail = null;
                        TreeNode<K,V> hi = null, hiTail = null;
                        int lc = 0, hc = 0;
                        for (Node<K,V> e = t.first; e != null; e = e.next) {
                            int h = e.hash;
                            TreeNode<K,V> p = new TreeNode<K,V>
                                    (h, e.key, e.val, null, null);
                            if ((h & n) == 0) {
                                if ((p.prev = loTail) == null)
                                    lo = p;
                                else
                                    loTail.next = p;
                                loTail = p;
                                ++lc;
                            }
                            else {
                                if ((p.prev = hiTail) == null)
                                    hi = p;
                                else
                                    hiTail.next = p;
                                hiTail = p;
                                ++hc;
                            }
                        }
                        ln = (lc <= UNTREEIFY_THRESHOLD) ? untreeify(lo) :
                                (hc != 0) ? new TreeBin<K,V>(lo) : t;
                        hn = (hc <= UNTREEIFY_THRESHOLD) ? untreeify(hi) :
                                (lc != 0) ? new TreeBin<K,V>(hi) : t;
                        setTabAt(nextTab, i, ln);
                        setTabAt(nextTab, i + n, hn);
                        setTabAt(tab, i, fwd);
                        advance = true;
                    }
                }
            }
        }
    }
}
```

对`addCount`进行展开：
`addCount`主要衔接以下模块功能：
- 计数模块：维护 ConcurrentHashMap 当前有多少个元素。
- 扩容模块：当元素数量达到阈值时，触发 transfer()，开始扩容。
```java

/**
 * Table of counter cells. When non-null, size is a power of 2.
 */
private transient volatile CounterCell[] counterCells;

/**
 * Base counter value, used mainly when there is no contention,
 * but also as a fallback during table initialization
 * races. Updated via CAS.
 * 基础计数器的值，主要在没有线程竞争的情况下使用，同时也作为哈希表初始化过程中发生并发竞争时的备用计数方式。通过 CAS 操作进行更新。
 */
private transient volatile long baseCount;

/**
 * The largest possible table capacity.  This value must be
 * exactly 1<<30 to stay within Java array allocation and indexing
 * bounds for power of two table sizes, and is further required
 * because the top two bits of 32bit hash fields are used for
 * control purposes.
 * 哈希表可能达到的最大容量。
 * 这个值必须恰好为 1 << 30，以确保对于容量为 2 的幂次方的哈希表，其数组分配和索引操作不会超出 Java 数组的分配及索引范围。
 * 此外，还有一个原因：32 位哈希值字段的最高两位被用于控制用途，因此也要求最大容量为 1 << 30。
 */
private static final int MAXIMUM_CAPACITY = 1 << 30;

/**
 * Adds to count, and if table is too small and not already
 * resizing, initiates transfer. If already resizing, helps
 * perform transfer if work is available.  Rechecks occupancy
 * after a transfer to see if another resize is already needed
 * because resizings are lagging additions.
 *
 * @param x the count to add
 * @param check if <0, don't check resize, if <= 1 only check if uncontended
 * 将指定的数量累加到元素计数中。如果哈希表容量过小，并且当前没有正在进行的扩容操作，则启动扩容。
 * 如果当前已经处于扩容过程中，并且还有可用的迁移任务，则协助执行数据迁移。
 * 在完成一次数据迁移后，重新检查哈希表的元素数量，以判断是否已经需要再次扩容。这是因为扩容操作可能跟不上元素添加的速度，导致元素数量持续增长。
 */
private final void addCount(long x, int check) {
    //分散计数的数组
    CounterCell[] cs; 
    
    // b：baseCount 原来的值
    // s：更新后的计数值，或者后续汇总得到的元素总数
    long b, s;
    if ((cs = counterCells) != null || //如果开启了分散计数，则不基于baseCount去计数
            !U.compareAndSetLong(this, BASECOUNT, b = baseCount, s = b + x)) { //以CAS的方式去计数（但存在竞争激烈的情况，counterCells是分散计数，是避开竞争激烈的一种方式）
                                                                                //只有计数失败才会进入if，进行分段计数
        //if内部：尝试找到一个 CounterCell，然后使用 CAS 更新这个 CounterCell 的 value。
        
        // c：当前线程准备更新的 CounterCell
        // v：该 CounterCell 原来的计数值
        // m：CounterCell 数组的长度减 1
        CounterCell c; 
        long v; 
        int m;

        //默认认为本次 CAS 没有发生竞争
        //为false认为发生竞争
        boolean uncontended = true;

        //尝试更新 CounterCell
        if (cs == null  //判断“分散计数数组有没有初始化” 
                || (m = cs.length - 1) < 0 //判断数组长度有效性
                //判断当前线程计算出的数组槽位有没有CounterCell，为null就是没有
                //探测值：ThreadLocalRandom.getProbe()，不同线程通常具有不同的 probe 值
                //这样的话————多个线程就有机会分散到不同的计数单元上
                //ThreadLocalRandom.getProbe() & m 取模，用这种方式来确定当前执行线程负责的那个cell
                || (c = cs[ThreadLocalRandom.getProbe() & m]) == null 
                || !(uncontended = U.compareAndSetLong(c, CELLVALUE, v = c.value, v + x))) { //CAS 更新 CounterCell 失败，说明发生竞争
            //分段计数机制的初始化和冲突处理中心
            //目前不进一步分析
            fullAddCount(x, uncontended);
            return;
        }
        if (check <= 1) 
            return;
        s = sumCount();
    }
    if (check >= 0) {
        Node<K,V>[] tab, nt; int n, sc;
        while (s >= (long)(sc = sizeCtl)  //当前元素数量 >= 扩容阈值（initTable后，sizeCtl就是扩容阈值了，值是16 x 0.75）
                && (tab = table) != null //旧的table还存在，因为存在：旧table扩容完毕的情况
                && (n = tab.length) < MAXIMUM_CAPACITY) { //不超过最大容量
            int rs = resizeStamp(n) << RESIZE_STAMP_SHIFT;
            if (sc < 0) {
                if (sc == rs + MAX_RESIZERS || sc == rs + 1 ||
                        (nt = nextTable) == null || transferIndex <= 0)
                    break;
                if (U.compareAndSetInt(this, SIZECTL, sc, sc + 1))
                    transfer(tab, nt);
            }
            else if (U.compareAndSetInt(this, SIZECTL, sc, rs + 2))
                transfer(tab, null);
            s = sumCount();
        }
    }
}
```

## 四、`get`取的逻辑
```java
public V get(Object key) {
    Node<K,V>[] tab; Node<K,V> e, p; int n, eh; K ek;
    //扰动函数计算，后续通过过hash的低位定位bin
    int h = spread(key.hashCode());
    if ((tab = table) != null  //校验下全局table是不是为null的，table的初始化是由首次put触发，而不是new ConcurrentHashMap();
            && (n = tab.length) > 0  //再通过长度校验
            //判断下定位的bin中有没有Node节点，bin是空也就没必要有“找”的逻辑了————这里就是通过扰动hash的低位定位的桶
            //有必要
            && (e = tabAt(tab, (n - 1) & h)) != null) {
        if ((eh = e.hash) == h) { //走到这里，说明bin中有元素，再校验下hash值
            if ((ek = e.key) == key || (ek != null && key.equals(ek))) //引用相同或者逻辑值相同
                                                                        //如果引用相同，也有可能是类似get(new String("XXXXX"));的操作
                return e.val;
        }
        else if (eh < 0) //hash值小于0，表示非链表结构
            //ForwardingNode和TreeBin均重写了find逻辑
            return (p = e.find(h, key)) != null ? p.val : null;
        while ((e = e.next) != null) { //遍历桶内的所有节点作对比
            if (e.hash == h &&
                    ((ek = e.key) == key || (ek != null && key.equals(ek))))
                return e.val;
        }
    }
    //其他情况都返回null
    return null;
}
```

## 五、好设计
1、在`addCount`中：如果 baseCount 竞争严重，所有线程都反复 CAS 同一个位置，效率可能下降。因此 ConcurrentHashMap 使用分散计数，这样，不同线程可以尝试更新不同的 CounterCell，减少对单一计数位置的竞争。

2、扰动函数————hash计算，通过移位和异或的方式将高位信息混入低位中，参与`table[i]`的`i`计算

3、`Node.val`已经是`volatile`，但是不能说明`table[i]`是`volatile`的，所以需要用`Unsafe`直接操作，这也帮助了`get()`操作不需要`synchronized`操作

4、ConcurrentHashMap 的扩容不是一次性复制整个 table，而是以 bin（桶）为基本单位进行迁移。

5、链表树化，和树退化成链表的阈值不同，是为了避免震荡————树化是8，退化是6

6、sizeCtl 在整个生命周期中的变化：
- 0:尚未初始化
- -1:正在初始化table ———— 逻辑在initTable中，多个线程已CAS的方式去抢占修改，谁把sizeCtl成功改成-1，谁就有初始化哈希表的门票
- 12:扩容阈值（假设容量为16）
- 负数：扩容标识及参与线程状态
- 24：新数组容量32，对应扩容阈值