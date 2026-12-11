# ReentrantLock原理分析
## 一、ReentrantLock类图
![ReentrantLock类图](../picture/并发编程/ReentrantLock原理分析/ReentrantLock类图.png)
```text
｜--AQS
    |--Sync--在ReentrantLock内部继承AQS
        ｜--NonfairSync--继承Sync
        ｜--FairSync--继承Sync
|--Lock接口
    ｜--ReentrantLock（组合了Sync）
```

## 二、AQS简介
> AQS相关的描述可以见： [The java.util.concurrent Synchronizer Framework](http://gee.cs.oswego.edu/dl/papers/aqs.pdf)

对论文部分内容的加工转述： AQS其目的在于建立一个通用的同步器机制，在功能上要求锁的可中断、可尝试、可超时，在性能上要比Synchronized锁要好（这是基于JDK1.5之前的背景）。
它是ReentrantLock、ReentrantReadWriteLock、Semaphore等同步器的基石。
![AQS类图](../picture/并发编程/ReentrantLock原理分析/AQS类图.png)

## 三、AQS同步队列机制
> 是对CLH队列的改造

![同步队列](../picture/并发编程/ReentrantLock原理分析/同步队列.png)
AQS有两个节点head，tail分别是头节点和尾节点指针，默认为null。
AQS中的内部静态类Node为链表节点，AQS会在线程获取锁失败后，线程会被阻塞并被封装成Node加
入到AQS队列中；当获取锁的线程释放锁后，会从AQS队列中的唤醒一个线程（节点）。

### 3.1 场景1:线程抢夺锁失败时，AQS队列的变化
1、AQS的head，tail分别代表同步队列头节点和尾节点指针，默认为null
![headAndTail](../picture/并发编程/ReentrantLock原理分析/headAndTail.png)

2、当第一个线程抢夺锁失败，同步队列会先初始化，随后线程会被封装成`Node`节点追加到AQS队列中。假设当前独占锁的的线程为`ThreadA`，抢占锁失败的线程为`ThreadB`。
- （1）同步队列初始化，首先会在队列中添加一个空Node，这个节点中的thread=null，代表当前获取锁成功的线程。随后，AQS的head和tail会同时指向这个节点。
- ![同步队列初始化](../picture/并发编程/ReentrantLock原理分析/同步队列初始化.png)
- （2）接下来将`ThreadB`封装成`Node`节点，追加到AQS队列。设置新节点的prev指向AQS队尾节点；将队尾节点的next指向新节点；最后将AQS尾节点指针指向新节点。此时AQS变化，如下图：
- ![竞争](../picture/并发编程/ReentrantLock原理分析/竞争.png)
- （3）当下一个线程抢夺锁失败时，重复上面步骤即可。将线程封装成Node，追加到AQS队列。假设此次抢占锁失败的线程为ThreadC，此时AQS变化，如下图：
- ![竞争1](../picture/并发编程/ReentrantLock原理分析/竞争1.png)

### 3.2 场景2:线程被唤醒时，AQS队列的变化
ReentrantLock唤醒阻塞线程时，会按照**FIFO的原则从AQS中head头部开始唤醒首个节点中线程。**
`head`节点表示当前获取锁成功的线程`ThreadA`节点。
当`ThreadA`释放锁时，它会唤醒后继节点线程`ThreadB`，`ThreadB`开始尝试获得锁，如果`ThreadB`获得锁成功，会将自己设置为AQS的头节点。`ThreadB`获取锁成功后，AQS变化如下：
1. `head`指针指向`ThreadB`节点
2. 将原来头节点的`next`指向`Null`，从AQS中删除。
3. 将`ThreadB`节点的`prev`指向`Null`，设置节点的`thread=null`。

## 四、ReentrantLock源码分析：锁的获取
### 4.1 公平锁获取方式（JDK1.8）
调用链：
```text
FairSync.lock()
  └─ AbstractQueuedSynchronizer.acquire(1)
       ├─ FairSync.tryAcquire(1)
       │    └─ 成功：直接返回
       │    └─ 失败：继续往下
       ├─ addWaiter(Node.EXCLUSIVE)
       │    └─ 当前线程加入等待队列
       └─ acquireQueued(node, 1)
            ├─ 轮到自己：再次 tryAcquire
            ├─ 没轮到或锁仍被占用：park 阻塞
            └─ 被 unlock 唤醒：重新尝试
```

```java
static final class FairSync extends Sync {
    private static final long serialVersionUID = -3000897897090466540L;

    final void lock() {
        acquire(1);
    }
    //...
}
```
深入进`acquire`中，这是AQS提供的：
```java
    @ReservedStackAccess
    public final void acquire(int arg) {
    //arg的值是1
        if (!tryAcquire(arg) && //尝试获取锁，获取不到返回false， !!tryAcquire(arg) 的值就是true
            acquireQueued(addWaiter(Node.EXCLUSIVE), arg)) //入队，并且循环尝试，记录阻塞标志
            selfInterrupt(); //设置阻塞标志
    }
```
展开看`tryAcquire(arg)`, 也就是`tryAcquire(1)`:
```java
        @ReservedStackAccess
        //若锁是未锁定状态state=0,CAS修改state=1，修改成功说明当前线程获取锁成功，设置当前线程为锁持有者，然后返回true
        protected final boolean tryAcquire(int acquires) {
            final Thread current = Thread.currentThread(); //当前线程，这个没什么好说的
            int c = getState(); // 拿到private volatile int state的值，其初始化的值是0， 0意味着锁空闲，可以尝试获取锁
            if (c == 0) { //成立说明未锁定
                if (!hasQueuedPredecessors() && //当前线程准备抢锁时，AQS 等待队列里是否有比自己更早排队的人。如果有，公平锁就不允许当前线程插队。
                                                //具体判断是：队列为空 或者 队列不为空但是当前队列头节点的线程是自己，那就去尝试获取锁，返回的是false
                    compareAndSetState(0, acquires)) { //acquires的值为1，原子地将state的值设置为1
                    setExclusiveOwnerThread(current); //设置当前线程为独占资源持有者
                    return true;
                }
            }
            //如果当前线程就是持有者，重入次数+1--->state + 1
            else if (current == getExclusiveOwnerThread()) {
                int nextc = c + acquires; //重入次数计算
                if (nextc < 0)
                    throw new Error("Maximum lock count exceeded");
                setState(nextc);
                return true;
            }
            //其他情况都是尝试拿锁失败
            return false;
        }

        public final boolean hasQueuedPredecessors() {
            // The correctness of this depends on head being initialized
            // before tail and on head.next being accurate if the current
            // thread is first in queue.
            Node t = tail; // Read fields in reverse initialization order
            Node h = head;
            Node s;
            return h != t && 
                    ((s = h.next) == null || s.thread != Thread.currentThread()); 
        }
```
`tryAcquire`尝试获取锁之后，会执行`acquireQueued(addWaiter(Node.EXCLUSIVE), arg)`，先看`addWaiter(Node.EXCLUSIVE)`:
```java
private Node addWaiter(Node mode) {
        //这里的mode是Node.EXCLUSIVE，说明是独占模式
        Node node = new Node(Thread.currentThread(), mode); //新创建一个node节点,将当前线程封装进去
        // Try the fast path of enq; backup to full enq on failure ———— Doug lea的注释
        Node pred = tail; 
        if (pred != null) { // 尾指针不指向null,说明队列不为空，则将node节点加进AQS队列中
            node.prev = pred;
            if (compareAndSetTail(pred, node)) {
                pred.next = node;
                return node;
            }
        }
        enq(node); //AQS队列为空的情况
        return node;
    }

    //通过自旋插入结点到同步队列AQS中，如果队列为空时，需先初始化队列
    private Node enq(final Node node) {
        for (;;) { //自旋，至少会有两次循环
            Node t = tail;
            if (t == null) { // Must initialize
                            // 队列为空，先初始化队列
                if (compareAndSetHead(new Node())) // CAS插入结点
                    tail = head;
            } else { // 插入新结点，追加到结点的尾部
                node.prev = t;
                if (compareAndSetTail(t, node)) {
                    t.next = node;
                    return t;
                }
            }
        }
    }
```
node节点入队之后，**说明当前正在执行的线程没有获取到锁之后被记录**，然后再看`acquireQueued`:
```java
    @ReservedStackAccess
    final boolean acquireQueued(final Node node, int arg) { //arg的值是1， 当前正在执行的线程被包装进node中
        boolean failed = true;
        try {
            boolean interrupted = false; //主要是告诉上层，等待期间是否发生过中断
            for (;;) { //不断的轮询操作
                final Node p = node.predecessor(); //获取节点的前继节点
                if (p == head && tryAcquire(arg)) { //如果是前继是head节点，说明当前是队列头节点，有资格再去获取锁（只有队首有资格抢锁————公平锁）
                    setHead(node); //说明拿到锁，调整AQS队列：出队成为新队头
                    p.next = null; // help GC ———— Doug Lea的注释
                    failed = false; // 说明拿锁成功，后续不需要取消获取了
                    return interrupted;
                }
                //因为是公平锁，所以非队头节点没有资格去抢占锁
                if (shouldParkAfterFailedAcquire(p, node) &&
                    parkAndCheckInterrupt())
                    interrupted = true;
            }
        } finally {
            if (failed) //为false，说明抢锁成功，不需要取消节点；否则就是因为出现异常需要取消线程抢锁请求
                cancelAcquire(node);
        }
    }

    //是否需要阻塞当前线程，根据前驱结点中的waitStatus来判断是否需要阻塞当前线程。
    //如果线程需要被阻塞，返回true
    private static boolean shouldParkAfterFailedAcquire(Node pred, Node node) {
        int ws = pred.waitStatus; //前继节点的状态，pred就是node的前继节点
        if (ws == Node.SIGNAL) //前继节点的状态为SIGNAL，说明当前执行的线程可以被唤醒继续执行，就是后续会执行park动作
            /*
             * This node has already set status asking a release
             * to signal it, so it can safely park.
             */
            return true;
        if (ws > 0) { // 前继节点已经被取消（只有CANCELLED的值>0)
            /*
             * Predecessor was cancelled. Skip over predecessors and
             * indicate retry.
             */
            do {
                node.prev = pred = pred.prev;
            } while (pred.waitStatus > 0); //CANCELLED节点被跳过，一直往队头找，直到第一个不是取消状态的node节点
            pred.next = node; //重新调整队列，取消状态的node可以认为被丢弃了
        } else {
            /*
             * waitStatus must be 0 or PROPAGATE.  Indicate that we
             * need a signal, but don't park yet.  Caller will need to
             * retry to make sure it cannot acquire before parking.
             */
            compareAndSetWaitStatus(pred, ws, Node.SIGNAL); //将node前继节点pred的状态更为SIGNAL，表示可以唤醒后继
        }
        return false;
    }

    private final boolean parkAndCheckInterrupt() {
        LockSupport.park(this); //阻塞当前线程
        return Thread.interrupted(); //1、返回当前线程的中断状态 2、清除中断状态
    }
```

## 五、ReentrantLock源码分析：锁的释放
再看下解锁`ReentrantLock.unlock`，整体的调用链条：
```text
ReentrantLock.unlock()
  → sync.release(1)
    → AQS.release(1)
      → ReentrantLock.Sync.tryRelease(1)
        → 修改 state、exclusiveOwnerThread
        → unparkSuccessor(head)
          → LockSupport.unpark(后继节点.thread)
```


```java
public void unlock() {
        sync.release(1);  //这里的sync有可能是NonfairSync或者FairSync，参数1代表只解一层，因为是可重入锁
}
```
进入到AQS中的`release`中：
```java
    @ReservedStackAccess
    public final boolean release(int arg) {
        if (tryRelease(arg)) { //尝试释放锁
            Node h = head; 
            if (h != null //说明队列部位空
                    && h.waitStatus != 0) //队首节点不为0，可以唤醒队内结点
                unparkSuccessor(h); //唤醒头节点代表的线程
            return true;
        }
        return false; //如果为false，说明state不为0，说明还需要后续的unlock操作（即：可重入次数 = unlock的次数）
    }
```
`tryRelease(1)`具体逻辑的展开：
```java
        @ReservedStackAccess
        protected final boolean tryRelease(int releases) {
            int c = getState() - releases; //可重入次数计算
            if (Thread.currentThread() != getExclusiveOwnerThread()) //不是当前线程就会抛异常，
                                                                    //正确的锁使用，一般是不会出现异常的，但是lock是共享的，需要防御下
                throw new IllegalMonitorStateException();
            boolean free = false;
            if (c == 0) { //可重入次数为0，意味着锁空闲，符合当前线程释放的逻辑
                free = true;
                setExclusiveOwnerThread(null); //置为null，为了下一个线程来竞争锁
            }
            setState(c); //更新可重入次数
            return free;
        }
```
`unparkSuccessor(h)`展开：
```java
    private void unparkSuccessor(Node node) {
        /*
         * If status is negative (i.e., possibly needing signal) try
         * to clear in anticipation of signalling.  It is OK if this
         * fails or if status is changed by waiting thread.
         */
        int ws = node.waitStatus;
        if (ws < 0) 
            compareAndSetWaitStatus(node, ws, 0); //这个节点当前没有需要特殊处理的唤醒信号了，设置为0
                                                    //释放锁和唤醒后继这件事正在发生，之前的SIGNAL请求应该被“消费掉”

        /*
         * Thread to unpark is held in successor, which is normally
         * just the next node.  But if cancelled or apparently null,
         * traverse backwards from tail to find the actual
         * non-cancelled successor.
         */
        //以下是从队尾开始向队头扫，找到最离队头最近的一个非取消状态的结点
        //从队尾开始扫描的原因：入队是从队尾开始入，会存在并发情况，所以从tail向head扫是最稳的
        Node s = node.next;
        if (s == null || s.waitStatus > 0) {
            s = null;
            for (Node t = tail; t != null && t != node; t = t.prev)
                if (t.waitStatus <= 0)
                    s = t;
        }
        if (s != null)
            LockSupport.unpark(s.thread);
    }
```

## 六、公平锁和非公平锁源码实现区别
