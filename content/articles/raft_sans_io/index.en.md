+++
title = 'Raft Sans-IO'
date = '2026-12-30'
description = 'How Sans-IO principles help design and build complex protocols with strong correctness guarantees.'
tags = ["go", "programming", "async", "distributed-systems"]
toc = true
readingTime = true
+++

In 2022, I decided to implement the Raft protocol in Go, mostly as an excuse to learn the language and tackle a topic that interested me: distributed systems, and more specifically the consensus problem.

I implemented the basics of the protocol, summarized on page 4 of the [original paper](https://raft.github.io/raft.pdf). That is, Raft's two main features: **leader election** and **log replication**.

In hindsight, I realized that this implementation was riddled with bugs and race conditions. My main regret was the lack of tests and the lack of guarantees that the protocol and its invariants were actually respected.

Looking back, I developed a conviction: providing guarantees that the code conforms to the specification is at least as important as the code itself. Test coverage, fuzzing, property-based testing, or formal proofs are all ways to get there.

The major flaw of my original implementation was that it was not designed to be tested from the start. The protocol core was completely tangled with asynchronous I/O operations (goroutines, channels, network calls, disk access, etc.). That made any attempt at validation complex, since it required mocking a large part of the system and introducing real time into tests.

Since then, I deepened my understanding of Go, Rust, distributed systems, and software architecture. So I decided to revisit this topic in December 2026, with a simple ambition: start from scratch, but this time with an architecture designed from day one to make testing easy and guarantee that the implementation upholds Raft's invariants.

{{< alert type="info" >}}
The goal of this article is to show how the [Sans-IO](https://sans-io.readthedocs.io/) approach allowed me to implement Raft so that it is testable and easy to maintain.
{{< /alert >}}

{{< linkcard url="https://github.com/margynn/Graft" title="Graft - Source code on GitHub" description="Sans-IO implementation of the Raft protocol in Go, with a deterministic simulation harness and fuzzing." >}}

---

<br/>

# 1. Distributed system? Consensus? Raft?

To understand Raft in depth, I refer you directly to the original paper, which is clear and accessible. Still, a few reminders will be useful for what follows.

First:

> A distributed system is a collection of independent processes that communicate and coordinate over a network.

For example, a group of Linux servers communicating with each other. Two fundamental characteristics define them:

1. **Processes are independent**: they do not share memory. Their only way to communicate is by exchanging messages over the network.
2. **The network is chaotic**: messages can be lost, duplicated, delayed, or delivered out of order. Transmission delays are variable and unpredictable.

Second, this is the context in which the **consensus** problem arises.

> How do you make a group of independent processes agree on a single decision, even when some of them can crash and the network guarantees neither message delivery nor transmission delays?

This is precisely the problem Raft aims to solve. Consensus plays a key role in building robust distributed systems. It allows a group of processes to agree on the same decision and maintain a consistent state despite member failures.

A consensus algorithm must guarantee three fundamental properties:

1. **Validity**: the decision made must be a value that was proposed by a process in the group.
2. **Agreement**: all processes that make a decision must make the same one.
3. **Termination**: every "correct" process eventually makes a decision.

{{< collapse title="Let's take an example" >}}

Consider three processes: A, B, and C. They need to agree on a value, for example `x = 42`. The consensus properties are then:

- **Validity**: if the processes decide `x = 42`, this value must have been proposed by at least one process.
- **Agreement**: if A decides `x = 42`, B and C cannot decide a different value.
- **Termination**: every process that functions properly eventually makes a decision.

In Raft's case, a group of `2N+1` processes can tolerate up to `N` failures. Without going into detail, Raft only assumes _non-Byzantine_ failures: group members follow the protocol, but may crash or become unreachable. No process deliberately tries to deceive the others by sending malicious messages.

{{< imgproc "meme.jpg" Fit "400x400" center />}}
{{< /collapse >}}

In Raft, the group is called a **cluster**, made up of processes called **nodes**. Logical time is divided into numbered **terms**, with at most one **leader** per term: it receives commands, appends them to its **log**, replicates them to the other nodes (**followers**), and maintains its authority by regularly sending **heartbeats**. If a follower stops receiving heartbeats, it becomes a **candidate** and starts an election. A command replicated on a majority of nodes (a **quorum**) is **committed**: each node can then apply it to its **state machine**, i.e., the application (for example, a key-value store).

Implementing Raft therefore means implementing **a node**. The same program runs on every machine, and it is by exchanging messages that nodes form a cluster. Raft's guarantees, its **invariants** (at most one leader per term, identical logs...), are not properties of a single node, but of the cluster as a whole.

On the user side, each node exposes a few operations that we will see in the examples:

- `Propose(cmd)`: submits a command to the cluster.
- `ReadIndex()`: guarantees an up-to-date read, without stale values (_linearizable_ read).
- `Transfer(node)`: the leader hands over leadership to another node.
- `AddMember(node)` / `RemoveMember(node)`: adds or removes a node from the cluster.

---

<br/>

# 2. The problem with my original implementation

My 2022 implementation revolved around a `Node` struct representing a cluster node, holding the Raft state (term, log, role, etc.) and a handful of channels used as signals. A main loop reacted to timers and these signals, spawning a goroutine for each handler:

```go
func run(node) {
    for {
        select {
        case <-electionTimer:        go becomeCandidate(node)   // real timer, random duration
        case <-heartbeatTicker:      go sendHeartbeats(node)    // network calls
        case <-node.SaveState:       go disk.save(node.state)   // disk write
        case <-node.Commit:          go node.applyLogs()        // state machine
        case <-node.ResetTimer:      go electionTimer.reset()
        case <-node.ShiftRole:       // role changed elsewhere, loop again
        }
    }
}
```

In parallel, gRPC handlers directly mutated that same state from their own goroutines:

```go
func onAppendEntries(req) {
    if req.term > node.term {
        node.becomeFollower(req.term) // → SaveState, ShiftRole, ResetTimer signals
    }
    node.resetTimer()
    if node.log.matches(req.prevIndex, req.prevTerm) {
        node.log.append(req.entries)  // → SaveState signal
    }
    node.updateCommitIndex(req.leaderCommit) // → Commit signal
    return ok // ⚠ replies before state is written to disk
}
```

And on the leader side, sending heartbeats mixed networking and state updates:

```go
func sendHeartbeats(node) {
    for peer in node.peers {             // one goroutine per peer
        go {
            res := grpc.appendEntries(peer, ...)
            if res.term > node.term { node.becomeFollower(res.term) }
            else { node.updateIndexes(peer, res) }
        }
    }
    if alive < quorum { node.becomeFollower(node.term) }
}
```

The problem is clear: **the protocol logic, Raft's decisions, is scattered across the main loop, network handlers, and leader goroutines.** Every decision triggers side effects (disk, timer, network) asynchronously, and state is mutated concurrently from multiple goroutines.

The outcome therefore depends on the clock, the network, and Go's scheduler. Consider the following scenario:

{{< steps >}}

1. **A** is leader and receives a command.
2. **A** loses connectivity with the rest of the cluster before replicating the command.
3. **B** is elected leader.
4. **A** regains network connectivity.

{{< /steps >}}

**Goal**: the command received by **A** was never applied.

With this architecture, testing this scenario means starting three `Node`s with real gRPC servers, cutting A's network at the right moment, waiting for a random election to succeed with `sleep`s, and then inspecting state still being mutated by multiple goroutines. **A slow, flaky, non-deterministic test.**

---

<br/>

# 3. Sans-IO: separating the protocol from its side effects

Sans-IO is a software architecture approach that consists of separating a protocol's logic from its side effects (network, disk, timers, etc.). The Sans-IO documentation describes four benefits of this approach:

1. **Simplicity**: the protocol core does not care about network errors or I/O operations. It focuses solely on protocol logic.
2. **Testability**: without I/O or asynchronous control flow, behavior becomes deterministic and much easier to test.
3. **Correctness**: simplicity and testability make it possible to increase test coverage and gain greater confidence in the implementation's correctness.
4. **Reusability**: the protocol core is independent of the I/O mechanism and can therefore be reused with different transports and execution models.

The documentation contains no code examples. It only offers recommendations and arguments for separating protocol from I/O. During my implementation, I split the node into two components:

- **Core / protocol**: the heart of the protocol; performs no I/O operations at all. It takes events as input and produces actions and state transitions as output.
- **Driver / IO**: the orchestrator of the core; it has no knowledge of the protocol. It executes all I/O operations: disk, network, concurrency, channels, backpressure, serialization, etc.

<br/>

## 3.1. Core

[Core source code](https://github.com/margynn/Graft/blob/7a1b69b8afdaca3dbe5cfc4dcad2389a94708079/core)

**With Sans-IO, what you are really writing is a state machine of the protocol!** The entire protocol goes through a single **synchronous and deterministic** function: `Step`. Inputs and outputs are closed types that are easy to `switch` on.

```go
// What can happen to the node
type Input  = Tick | Receive{msg} | Propose{data} | ...

// What the node asks of the outside world
type Output = Persist{term, vote, entries} | Send{to, msg} | Commit{entries} | ...

func (n *Node) Step(in Input) []Output {
  var out []Output
  switch in {
    case Tick:    out = n.onTick()
    case Receive: out = n.onReceive(in.msg)
    case Propose: out = n.onPropose(in.data)
    ...
  }
  // Step itself prepends a Persist if term, vote, or log changed,
  // and appends a Commit if the commit index advanced.
  return out
}

func (n *Node) onTick() []Output {
    n.elapsed++
    if n.isLeader()                        { return n.heartbeat() }   // → []Send
    if n.elapsed >= n.electionTimeout      { return n.campaign() }    // → []Send
    return nil
}
```

In this implementation, the `core` knows nothing about side effects: no clock, no network, no disk. All interactions go through typed inputs and outputs. For example, time only exists for it through `Tick` inputs emitted from the outside, which it simply counts.
The randomness of the election timeout comes from a generator initialized with a seed (`WithSeed`): with the same seed and the same inputs, you get the exact same outputs.

Inside the `core`, there is no concurrency, no goroutines, no need for mutexes or channels. The implementation is deterministic and guarantees:

- That the same inputs, from the same initial state, produce the same outputs and the same final state.
- That every branch of the `core` can be reached by feeding the right inputs.
- That every transition is reproducible, making bug diagnosis and reproduction much easier.

You can also check invariants at every step. Most of them apply to the cluster (at most one leader per term, the same committed entries everywhere): you just have several `core` instances talk to each other in the same test.

Finally, simulating network failures becomes trivial. Since the `core` only exposes message inputs and outputs, you can simulate network chaos by dropping, delaying, duplicating, and reordering messages between `core` instances. `core` tests no longer need to mock any I/O; they just simulate their effects directly.

<br/>

## 3.2. Driver

[Driver source code](https://github.com/margynn/Graft/tree/7a1b69b8afdaca3dbe5cfc4dcad2389a94708079/driver)

Since the `core` performs no I/O, side effects still have to live somewhere. They live outside the `core`: in the `driver`.

The `driver`'s role is to orchestrate the `core` and the dependencies that perform I/O. It receives the implementations of the various dependencies provided by the user (storage, transport, state machine), and it manages the real clock and goroutines. It makes no protocol decisions: it executes the outputs of `Step`, in order, and provides an API for the user.

{{< svg "driver.svg" >}}

A node is a `driver` and its `core`, plus the implementations provided by the user. A cluster is several nodes connected through their `Transport`.

This means a user of the library should only ever interact with the `driver`, never with the `core` directly. The `driver` provides the `Storage` (for the Raft log), `StateMachine` (for the state machine), and `Transport` (for sending messages between nodes) abstractions, and the user supplies concrete implementations.

```go
// Where to write: a simple durable key → blob store. The driver manages keys and format.
type Storage interface {
  Put(key string, value []byte) error
  Get(key string) ([]byte, error)
  Delete(key string) error
  List() ([]string, error)
}

// How to talk to other nodes in the cluster: opaque bytes.
type Transport interface {
  Send(to NodeID, payload []byte) error
}

// What to do with committed commands: the application (e.g., a key-value store).
type StateMachine interface {
  Apply(index Index, command []byte) ([]byte, error)
  LastApplied() (Index, error)
}

func (d *Driver) Run() {
  for {
    select {
    case <-ticker.C:          in = Tick{}
    case msg := <-delivered:  in = Receive{msg}    // via Driver.Deliver, called by Transport
    case cmd := <-proposals:  in = Propose{cmd}    // via Driver.Propose
    }
    out := d.core.Step(in)
    d.storage.Put(collect[Persist](out))                         // 1. durable first (eliminates the bug from section 2)
    for s in collect[Send](out)   { go d.transport.Send(s) }     // 2. send messages (bounded per peer)
    for c in collect[Commit](out) { d.applier <- c.entries }     // 3. StateMachine.Apply, in log order
  }
}

func main() {
  // Initialize the driver
  d, _ := driver.New(store, transport, fsm)
  defer d.Stop()

  // Write (replicated & applied)
  p, _ := d.Propose(ctx, []byte("hello=world"))
  _, _ = p.Wait(ctx)

  // Linearizable read
  if err := d.ReadIndex(ctx); err == nil {
    val, _ := fsm.Get("hello")
  }
}
```

That is the whole point of Sans-IO: **the `core` decides, the `driver` executes**. Of course, complexity has not completely vanished. The `driver` still has its goroutines, timers, and network calls. But it is now isolated in intentionally "dumb" code that knows nothing about the protocol.

And the `core` itself can be reused with any `Transport`, `Storage`, or `StateMachine`. And this is where it gets interesting: to test the protocol, you do not even need the `driver` anymore. You just call `Step`.

---

<br/>

# 4. Testing Raft without I/O

[Test harness source code](https://github.com/margynn/Graft/tree/7a1b69b8afdaca3dbe5cfc4dcad2389a94708079/core/test)

Thanks to Sans-IO, testing our implementation simply means calling `Step` and validating protocol invariants. Specifically, for Raft, the invariants tested are:

{{< table col-header >}}
| Invariant | What is checked |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| Election Safety | At most one leader per term. |
| Leader Completeness | A new leader has all entries already committed in previous terms. |
| State Machine Safety | An entry committed at a given index is the same on all nodes. |
| Log Matching | If two logs contain an entry with the same index and term, they are identical up to that index. |
{{< /table >}}

The goal of the harness is to simulate a Raft cluster. It instantiates `core` nodes and simulates the network transport, disk persistence, and clock, as well as user commands like `Propose`, `Transfer`, `AddMember`, and `RemoveMember`.

The advantage of this approach is that you can easily control everything outside the protocol itself. All side effects are simulated deterministically in the harness using a seeded random number generator.

You can therefore easily replay scenarios, as well as run logical **fuzzing** (generating thousands of random sequences of events and failures) to uncover cases that violate the protocol's invariants. This is the principle behind **Deterministic Simulation Testing (DST)**, applied here directly to the `core` (an approach taken even further across the entire I/O stack by systems like FoundationDB or TigerBeetle).

```go
f.Fuzz(func(t *testing.T, seed uint64) {
  c, err := harness.New(
    3,
    harness.WithSeed(seed),
    harness.WithChaos(
      harness.ChaosConfig{
        Drop:     10, // %
        Delay:    20, // %
        Crash:     1, // %
        Restart:  10, // %
      }),
  )
  for range 100 {
    if err := c.Tick(); err != nil { // Fails on invariant violation
      t.Fatal(err)
    }
    // Triggers user events: Propose, Transfer, AddMember, RemoveMember.
}
```

With this approach, we can easily test the scenario from section 2 in a single test process:

```go
func TestScenario(t *testing.T) {
    c, _ := harness.New(harness.WithSeed(42)) // no chaos: we control everything
    c.AddMember()
    c.AddMember()
    c.Ticks(2 * core.ElectionTicks)           // the cluster elects a leader

    // 1. A is leader and receives a command.
    a := c.Leaders()[0]
    res, _ := c.Propose(a)                    // appended to A's log, not yet replicated

    // 2. A loses connectivity with the rest of the cluster before replicating the command.
    c.Isolate(a)

    // 3. B is elected leader.
    c.Ticks(2 * core.ElectionTicks)
    b := c.Leaders()[0]                       // A, isolated, is not counted
    assert(b != a && c.Term(b) > res.Term)

    // 4. A regains network connectivity.
    c.Heal(a)
    c.Ticks(2 * core.ElectionTicks)           // A sees B's term and steps down to follower

    // A's command was never committed: its entry was overwritten by B's log.
    assert(c.Committed(res.Index).Term != res.Term)
    // And on every Tick, the harness already checked all invariants.
}
```

We are no longer just testing individual functions of the `core`, but the behavior of the protocol and especially its invariants. That is what gives high confidence that the implementation conforms to the specification. And it is made completely trivial by an architecture designed from the start to be tested.

However, while Sans-IO simplifies our mental model of the implementation, it also introduces some limits:

{{< alert type="warning" title="Limits to keep in mind" >}}

- **Verbosity**: complex asynchronous operations require more intermediate states.
- **Memory allocations**: `Input`/`Output` exchanges introduce additional allocations.
- **Driver responsibility**: the `core` cannot guarantee that the `driver` respects persistence and delivery preconditions.
- **No parallelism**: the `core` is sequential. Heavy CPU tasks must be offloaded to the `driver`.

{{< /alert >}}

> My main takeaway is that testability has to be treated as a constraint from the very first line of code. Separating who **decides** from who **executes** turns unreproducible bugs into deterministic tests. And the Sans-IO approach applies anywhere complex logic and I/O mix (network protocols, P2P...).

{{< collapse title="Demo: Graft REPL" >}}
Graft provides a demo REPL to run a Raft cluster in a single process. You can inspect cluster state, change membership, submit commands, etc.

```sh
go run ./example -dir ./data

cluster ready (leader: node 1, dir: ./data)
graft kv repl — type 'help' for commands

> status
node 1: role=leader    term=1 commit=1 voters=[1] learners=[]

> log 1
seg_0000000000000000: term=1 votedFor=1 snap=0 entries=1
> seed 5
seeded 5 keys

> log 1
seg_0000000000000000: term=1 votedFor=1 snap=0 entries=1
seg_0000000000000001: term=1 votedFor=1 snap=0 entries=1
seg_0000000000000002: term=1 votedFor=1 snap=0 entries=1
seg_0000000000000003: term=1 votedFor=1 snap=0 entries=1
seg_0000000000000004: term=1 votedFor=1 snap=0 entries=1
seg_0000000000000005: term=1 votedFor=1 snap=0 entries=1

> data
k1 = v1
k2 = v2
k3 = v3
k4 = v4
k5 = v5

> add 2
ok

> add 3
ok

> status
node 1: role=leader    term=1 commit=10 voters=[1 2 3] learners=[]
node 2: role=follower  term=1 commit=10 voters=[1 2 3] learners=[]
node 3: role=follower  term=1 commit=10 voters=[1 2 3] learners=[]

> log 2
seg_0000000000000000: term=1 votedFor=0 snap=0 entries=0
seg_0000000000000001: term=1 votedFor=0 snap=0 entries=7
seg_0000000000000002: term=1 votedFor=0 snap=0 entries=1
seg_0000000000000003: term=1 votedFor=0 snap=0 entries=0
seg_0000000000000004: term=1 votedFor=0 snap=0 entries=1
seg_0000000000000005: term=1 votedFor=0 snap=0 entries=1
seg_0000000000000006: term=1 votedFor=0 snap=0 entries=0

> transfer 2
ok

> status
node 1: role=follower  term=2 commit=11 voters=[1 2 3] learners=[]
node 2: role=leader    term=2 commit=11 voters=[1 2 3] learners=[]
node 3: role=follower  term=2 commit=11 voters=[1 2 3] learners=[]

> stop 2
ok

> status
node 1: role=follower  term=3 commit=12 voters=[1 2 3] learners=[]
node 3: role=leader    term=3 commit=12 voters=[1 2 3] learners=[]
```

{{< /collapse >}}
