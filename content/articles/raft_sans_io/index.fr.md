+++
title = 'Raft Sans-IO'
date = '2026-12-30'
description = 'Comment les principes de Sans-IO permettent de penser et développer des protocoles complexes avec de fortes garanties de conformité.'
tags = ["go", "programmation", "async", "systèmes-distribués"]
toc = true
readingTime = true
+++

En 2022 j'avais décidé d'implémenter le protocole Raft en Go surtout comme un prétexte pour apprendre le langage et m'attaquer à un sujet qui m'intéressait : les systèmes distribués, et plus particulièrement le problème du consensus.

J'avais implémenté les bases du protocole, résumées à la page 4 du [papier original](https://raft.github.io/raft.pdf). C'est-à-dire les deux fonctionnalités principales de Raft : **l'élection du leader** et **la réplication du log**.

A posteriori, je me suis rendu compte que cette implémentation était truffée de bugs et de "race conditions". Mon principal regret fut le manque de tests et le manque de garanties quant au respect du protocole et de ses invariants.

Avec le recul, j'ai acquis une conviction : fournir des garanties que le code respecte la spécification est au moins aussi important que le code lui-même. La couverture de tests, le fuzzing, les tests de propriétés ou encore les preuves formelles sont autant de moyens d'y parvenir.

Le défaut majeur de mon implémentation de l'époque fut qu'elle ne soit pas pensée pour être testée dès le départ. Le cœur du protocole était entièrement mêlé à des opérations d'I/O asynchrones (goroutines, channels, appels réseau, accès disque, etc.). Cela rendait toute tentative de validation complexe, puisqu'il fallait mocker une partie importante du système et introduire du temps réel dans les tests.

Depuis cette expérience, j'ai approfondi ma compréhension de Go, de Rust, des systèmes distribués et de l'architecture logicielle. J'ai donc décidé de reprendre ce sujet en décembre 2026, avec une ambition simple : repartir de zéro, mais cette fois avec une architecture pensée dès le départ pour faciliter les tests et garantir que l'implémentation respecte les invariants du protocole Raft.

{{< alert type="info"  >}}
Le sujet de cet article est de montrer comment l'approche [Sans-IO](https://sans-io.readthedocs.io/) m'a permis d'implémenter Raft pour être testable et facile à maintenir.
{{< /alert >}}

{{< linkcard url="https://github.com/margynn/Graft" title="Graft — Code source sur GitHub" description="Implémentation Sans-IO du protocole Raft en Go, avec harnais de simulation déterministe et fuzzing." >}}

---

<br/>

# 1. Système distribué ? Consensus ? Raft ?

Pour comprendre Raft en profondeur je vous renvoie directement au papier original, qui est limpide et accessible. Néanmoins, quelques rappels seront utiles pour comprendre la suite.

Premièrement :

> Un système distribué est un ensemble de processus indépendants qui communiquent et se coordonnent à travers un réseau.

Par exemple, un groupe de serveurs Linux qui communiquent entre eux. Il y a deux caractéristiques fondamentales pour les définir :

1. **Les processus sont indépendants** : ils ne partagent pas de mémoire. Leur seul moyen de communiquer est l'échange de messages via le réseau.
2. **Le réseau est chaotique** : les messages peuvent être perdus, dupliqués, retardés, reçus dans le désordre. Les délais de transmission sont variables et imprévisibles.

Deuxièmement, c'est dans ce contexte qu'intervient le problème du **consensus**.

> Comment faire en sorte qu'un groupe de processus indépendants s'accordent sur une même décision, alors même que certains peuvent tomber en panne et que le réseau ne garantit ni la livraison ni les délais de transmission des messages ?

C'est précisément le problème que cherche à résoudre Raft. Le consensus joue un rôle important dans la construction de systèmes distribués robustes. Il permet à un groupe de processus de s'accorder sur une même décision et de maintenir un état cohérent malgré les pannes de certains membres.

Un algorithme de consensus doit garantir trois propriétés fondamentales :

1. **Validity** : la décision prise doit être une valeur qui a été proposée par un processus du groupe.
2. **Agreement** : tous les processus qui prennent une décision doivent prendre la même.
3. **Termination** : tout processus "correct" finit par prendre une décision.

{{< collapse title="Prenons un exemple" >}}

On considère trois processus : A, B et C. Ils doivent se mettre d'accord sur une valeur, par exemple `x = 42`. Les propriétés du consensus sont alors les suivantes :

- **Validity** : si les processus décident `x = 42`, cette valeur doit avoir été proposée par au moins un processus.
- **Agreement** : si A décide `x = 42`, B et C ne peuvent pas décider d'une valeur différente.
- **Termination** : chaque processus qui fonctionne correctement finit par prendre une décision.

Dans le cas de Raft, un groupe de `2N+1` processus peut tolérer jusqu'à `N` pannes. Sans entrer dans les détails, Raft suppose uniquement des pannes dites _non-byzantines_ : les membres du groupe respectent le protocole, mais peuvent tomber en panne ou devenir injoignables. Aucun processus ne cherche volontairement à tromper les autres en envoyant des messages malicieux.

{{< imgproc "meme.jpg" Fit "400x400" center />}}
{{< /collapse >}}

Dans Raft, le groupe est appelé **cluster** composé de processus appelés **nœuds**. Le temps logique est découpé en **termes** numérotés, avec au plus un **leader** par terme : celui-ci reçoit les commandes, les ajoute à son **log**, les réplique sur les autres nœuds (les **followers**) et maintient son autorité en envoyant régulièrement des **heartbeats**. Si un follower ne reçoit plus de heartbeat, il devient **candidat** et lance une élection. Une commande répliquée sur une majorité de nœuds (un **quorum**) est **commitée** : chaque nœud peut alors l'appliquer à sa **machine à états**, c'est-à-dire l'application (par exemple un store clé-valeur).

Implémenter Raft, c'est donc implémenter **un nœud**. Le même programme tourne sur chaque machine, et c'est en s'échangeant des messages que les nœuds forment un cluster. Les garanties de Raft, ses **invariants** (un seul leader par terme, des logs identiques…), ne sont pas des propriétés d'un nœud, mais du cluster tout entier.

Côté utilisateur, chaque nœud expose quelques opérations, qu'on retrouvera dans les exemples :

- `Propose(cmd)` : soumet une commande au cluster.
- `ReadIndex()` : garantit une lecture à jour, sans valeur périmée (lecture _linéarisable_).
- `Transfer(node)` : le leader cède sa place à un autre nœud.
- `AddMember(node)` / `RemoveMember(node)` : ajoute ou retire un nœud du cluster.

---

<br/>

# 2. Le problème de mon implémentation originale

Mon implémentation de 2022 tournait autour d'une structure `Node`, qui représente un nœud du cluster, et qui contenait l'état Raft (terme, log, rôle, etc.) et une poignée de channels servant de signaux. Une boucle principale réagissait aux timers et à ces signaux, en lançant chaque traitement dans une goroutine :

```go
func run(node) {
    for {
        select {
        case <-electionTimer:        go becomeCandidate(node)   // vrai timer, durée aléatoire
        case <-heartbeatTicker:      go sendHeartbeats(node)    // appels réseau
        case <-node.SaveState:       go disk.save(node.state)   // écriture disque
        case <-node.Commit:          go node.applyLogs()        // machine à états
        case <-node.ResetTimer:      go electionTimer.reset()
        case <-node.ShiftRole:       // le rôle a changé ailleurs, on reboucle
        }
    }
}
```

En parallèle, les handlers gRPC modifiaient directement ce même état, depuis leurs propres goroutines :

```go
func onAppendEntries(req) {
    if req.term > node.term {
        node.becomeFollower(req.term) // → signaux SaveState, ShiftRole, ResetTimer
    }
    node.resetTimer()
    if node.log.matches(req.prevIndex, req.prevTerm) {
        node.log.append(req.entries)  // → signal SaveState
    }
    node.updateCommitIndex(req.leaderCommit) // → signal Commit
    return ok // ⚠ répond avant que l'état soit écrit sur disque
}
```

Et côté leader, l'envoi des heartbeats mêlait réseau et mise à jour de l'état :

```go
func sendHeartbeats(node) {
    for peer in node.peers {             // une goroutine par pair
        go {
            res := grpc.appendEntries(peer, ...)
            if res.term > node.term { node.becomeFollower(res.term) }
            else { node.updateIndexes(peer, res) }
        }
    }
    if alive < quorum { node.becomeFollower(node.term) }
}
```

Le problème est visible : **la logique du protocole, les décisions de Raft, est éparpillée entre la boucle principale, les handlers réseau et les goroutines du leader.** Chaque décision déclenche des effets de bord (disque, timer, réseau) de manière asynchrone, et l'état est modifié de manière concurrente depuis plusieurs goroutines.

Le résultat dépend donc de l'horloge, du réseau et de l'ordonnanceur de Go. Imaginons le scénario suivant :

{{< steps >}}

1. **A** est leader et reçoit une commande.
2. **A** perd la connexion avec le reste du cluster avant de répliquer la commande.
3. **B** est élu leader.
4. **A** retrouve le réseau.

{{< /steps >}}

**Objectif** : la commande reçue par **A** n'a pas été appliquée.

Avec cette architecture, tester ce scénario implique de démarrer trois `Node` avec de vrais serveurs gRPC, de couper le réseau de A au bon moment, d'attendre qu'une élection aléatoire aboutisse avec des `sleep`, puis d'inspecter un état encore modifié par plusieurs goroutines. **Un test lent, instable, et non déterministe.**

---

<br/>

# 3. Sans-IO : séparer le protocole de ses effets de bord

Sans-IO est une approche d'architecture logicielle qui consiste à séparer la logique d'un protocole de ses effets de bord (réseau, disque, timers, etc.). La documentation de Sans-IO décrit les quatre avantages de cette approche :

1. **Simplicity** : le cœur du protocole ne se soucie pas des erreurs réseau ou des opérations d'I/O. Il se concentre uniquement sur la logique du protocole.
2. **Testability** : sans I/O ni contrôle asynchrone, le comportement devient déterministe et beaucoup plus simple à tester.
3. **Correctness** : la simplicité et la testabilité permettent d'augmenter la couverture de tests et d'avoir davantage confiance dans la correction de l'implémentation.
4. **Reusability** : le cœur du protocole est indépendant du mécanisme d'I/O et peut donc être réutilisé avec différents transports et modèles d'exécution.

La documentation ne contient aucun exemple de code. Elle contient seulement des recommandations et un argumentaire pour la séparation protocole / IO. Pendant mon implémentation, j'ai découpé le nœud en deux composants :

- **Core / protocol** : Le cœur du protocole, ne réalise aucune opération d'I/O : il reçoit des événements en entrée et produit des actions en sortie et des changements d'états.
- **Driver / IO** : L'orchestrateur du cœur, il n'a aucune connaissance du protocole. Il exécute toutes les opérations d'I/O : disque, réseau, asynchronisme, channels, backpressure, sérialisation, etc.

<br/>

## 3.1. Core

[Code source du core](https://github.com/margynn/Graft/blob/7a1b69b8afdaca3dbe5cfc4dcad2389a94708079/core)

**En Sans-IO, on se retrouve en réalité à écrire une machine à états du protocole!** Tout le protocole passe par une fonction **synchrone et déterministe** : `Step`. Les entrées et les sorties sont des types fermés sur lesquels il est facile de faire un `switch`.

```go
// Ce qui peut arriver au nœud
type Input  = Tick | Receive{msg} | Propose{data} | ...

// Ce que le nœud demande au monde extérieur
type Output = Persist{term, vote, entries} | Send{to, msg} | Commit{entries} | ...

func (n *Node) Step(in Input) []Output {
  var out []Output
  switch in {
    case Tick:    out = n.onTick()
    case Receive: out = n.onReceive(in.msg)
    case Propose: out = n.onPropose(in.data)
    ...
  }
  // Step ajoute lui-même un Persist en tête si le terme, le vote ou le log ont changé,
  // et un Commit à la fin si le commit index a avancé.
  return out
}

func (n *Node) onTick() []Output {
    n.elapsed++
    if n.isLeader()                        { return n.heartbeat() }   // → []Send
    if n.elapsed >= n.electionTimeout      { return n.campaign() }    // → []Send
    return nil
}
```

Dans cette implémentation, le `core` ne connaît rien des effets de bord. Ni l'horloge, ni le réseau, ni le disque. Toutes les interactions passent par des entrées/sorties typées. Par exemple, le temps n'existe pour lui qu'à travers des entrées `Tick`, émises depuis l'extérieur, qu'il se contente de compter.
L'aléa du timeout d'élection vient d'un générateur initialisé avec un seed (`WithSeed`) : avec le même seed et les mêmes entrées, on obtient les mêmes sorties.

Dans le `core`, aucune concurrence, aucune goroutine, pas besoin de mutex ou de channels. L'implémentation est déterministe et garantit :

- Que les mêmes entrées, à état initial identique, produisent les mêmes sorties et le même état final.
- Que toutes les branches du `core` peuvent être atteintes en fournissant les bonnes entrées.
- Que chaque transition est reproductible, ce qui facilite le diagnostic et la reproduction des bugs.

On peut également vérifier les invariants à chaque étape. La plupart portent sur le cluster (un seul leader par terme, les mêmes entrées commitées partout) : il suffit de faire dialoguer plusieurs `core` dans un même test.

Enfin, il devient trivial de simuler les aléas du réseau. Puisque le `core` expose uniquement des entrées/sorties de messages, on peut simuler l'aléatoire du réseau en supprimant, retardant, dupliquant, réordonnant les messages entre instances de `core`. Les tests du `core` ne doivent plus mocker aucun IO, ils peuvent juste en simuler les effets simplement.

<br/>

## 3.2. Driver

[Code source du driver](https://github.com/margynn/Graft/tree/7a1b69b8afdaca3dbe5cfc4dcad2389a94708079/driver)

Puisque le `core` n'exécute aucun IO, les effets de bord doivent bien vivre quelque part. Ils vivent à l'extérieur du `core` : dans le `driver`.

Le rôle du `driver` est d'orchestrer le `core` et les dépendances qui exécutent les I/O. Il reçoit les implémentations des différentes dépendances fournies par l'utilisateur (stockage, transport, machine à états), et c'est lui qui gère l'horloge réelle et les goroutines. Il ne prend aucune décision protocolaire : il exécute les sorties de `Step`, dans l'ordre, et fournit une API pour l'utilisateur.

{{< svg "driver.svg" >}}

Un nœud, c'est un `driver` et son `core`, plus les implémentations fournies par l'utilisateur. Un cluster, c'est plusieurs nœuds reliés par leur `Transport`.

Ce qui signifie qu'un utilisateur de la librairie ne doit interagir qu'avec le `driver`, jamais avec le `core` directement. Le `driver` fournit les abstractions de `Storage` (pour le Raft log), `StateMachine` (pour la machine à états), `Transport` (pour le transport de messages entre nœuds), et l'utilisateur fournit des implémentations concrètes.

```go
// Où écrire : un simple key → blob durable. Le driver gère les clés et le format.
type Storage interface {
  Put(key string, value []byte) error
  Get(key string) ([]byte, error)
  Delete(key string) error
  List() ([]string, error)
}

// Comment parler aux autres nœuds du cluster : des octets opaques.
type Transport interface {
  Send(to NodeID, payload []byte) error
}

// Quoi faire des commandes validées : l'application (ex. un store clé-valeur).
type StateMachine interface {
  Apply(index Index, command []byte) ([]byte, error)
  LastApplied() (Index, error)
}

func (d *Driver) Run() {
  for {
    select {
    case <-ticker.C:          in = Tick{}
    case msg := <-delivered:  in = Receive{msg}    // via Driver.Deliver, appelé par le Transport
    case cmd := <-proposals:  in = Propose{cmd}    // via Driver.Propose
    }
    out := d.core.Step(in)
    d.storage.Put(collect[Persist](out))                         // 1. durable avant tout (élimine le bug de la section 2)
    for s in collect[Send](out)   { go d.transport.Send(s) }     // 2. envoi des messages (borné par pair)
    for c in collect[Commit](out) { d.applier <- c.entries }     // 3. StateMachine.Apply, dans l'ordre du log
  }
}

func main() {
    // Initialisation du driver
  d, _ := driver.New(store, transport, fsm)
  defer d.Stop()

  // Écriture (répliquée & appliquée)
  p, _ := d.Propose(ctx, []byte("hello=world"))
  _, _ = p.Wait(ctx)

  // Lecture linéarisable
  if err := d.ReadIndex(ctx); err == nil {
    val, _ := fsm.Get("hello")
  }
}
```

C'est là tout l'intérêt de Sans-IO : **le `core` décide, le `driver` exécute**. Évidemment, la complexité n'a pas disparu totalement. Le `driver` a toujours ses goroutines, ses timers et ses appels réseau. Mais elle est maintenant isolée dans un code volontairement « bête », qui ne connaît rien du protocole.

Et le `core`, lui, peut être réutilisé avec n'importe quel `Transport`, `Storage` ou `StateMachine`. Et c'est là que ça devient intéressant : pour tester le protocole, on n'a même plus besoin du `driver`. Il suffit d'appeler `Step`.

---

<br/>

# 4. Tester Raft sans IO

[Code source du harnais de test](https://github.com/margynn/Graft/tree/7a1b69b8afdaca3dbe5cfc4dcad2389a94708079/core/test)

Grâce à Sans-IO, tester notre implémentation consiste simplement à exécuter `Step` et à valider des invariants du protocole. En particulier, pour Raft, les invariants testés sont :

{{< table col-header >}}
| Invariant | Ce qui est vérifié |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| Election Safety | Au plus un leader par terme. |
| Leader Completeness | Un nouveau leader possède toutes les entrées déjà commitées des termes précédents. |
| State Machine Safety | Une entrée commitée à un index est la même sur tous les nœuds. |
| Log Matching | Si deux logs ont une entrée de même index et même terme, ils sont identiques jusqu'à cet index. |
{{< /table >}}

Le but du harnais est de simuler un cluster Raft. Il instancie des nœuds / `core` et simule le transport réseau, la persistance sur disque et l'horloge, ainsi que les commandes reçues de l'utilisateur, comme `Propose`, `Transfer`, `AddMember`, `RemoveMember`.

L'avantage de cette approche est que l'on contrôle très simplement tout ce qui est en dehors du protocole lui-même. Tous les effets de bord sont simulés de façon déterministe dans le harnais avec un générateur d'aléatoire seedé.

On peut donc rejouer des scénarios facilement, mais également faire du **fuzzing** logique (générer des milliers de séquences aléatoires d'événements et de pannes) pour découvrir des cas qui violent les invariants du protocole. C'est le principe du **Deterministic Simulation Testing (DST)**, ici appliqué directement au `core` (une approche poussée encore plus loin sur toute la pile I/O par des systèmes comme FoundationDB ou TigerBeetle).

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
    if err := c.Tick(); err != nil { // Échoue à la violation d'un invariant
      t.Fatal(err)
    }
    // Déclenche des événements utilisateur : Propose, Transfer, AddMember, RemoveMember.
}
```

Avec cette approche on peut facilement tester le scénario de la section 2 avec un seul processus de test :

```go
func TestScenario(t *testing.T) {
    c, _ := harness.New(harness.WithSeed(42)) // pas de chaos : on contrôle tout
    c.AddMember()
    c.AddMember()
    c.Ticks(2 * core.ElectionTicks)           // le cluster élit un leader

    // 1. A est leader et reçoit une commande.
    a := c.Leaders()[0]
    res, _ := c.Propose(a)                    // ajoutée au log de A, pas encore répliquée

    // 2. A perd la connexion avec le reste du cluster avant de répliquer la commande.
    c.Isolate(a)

    // 3. B est élu leader.
    c.Ticks(2 * core.ElectionTicks)
    b := c.Leaders()[0]                       // A, isolé, n'est pas compté
    assert(b != a && c.Term(b) > res.Term)

    // 4. A retrouve le réseau.
    c.Heal(a)
    c.Ticks(2 * core.ElectionTicks)           // A voit le terme de B et redevient follower

    // La commande de A n'a jamais été commitée : son entrée a été écrasée par le log de B.
    assert(c.Committed(res.Index).Term != res.Term)
    // Et à chaque Tick, le harnais a déjà vérifié les invariants.
}
```

On ne teste plus seulement les fonctions individuelles du `core` mais le comportement du protocole et notamment ses invariants. C'est ce qui donne une confiance élevée que l'implémentation suit bien la spécification. Et cela est rendu complètement trivial grâce à l'architecture choisie et pensée dès le départ pour être testée.

Cependant, bien que Sans-IO simplifie notre modèle mental de l'implémentation, il introduit aussi des limites :

{{< alert type="warning" title="Limites à garder à l'esprit" >}}

- **Verbosité** : les opérations asynchrones complexes nécessitent davantage d'états intermédiaires.
- **Allocations mémoire** : les échanges `Input`/`Output` entraînent des allocations supplémentaires.
- **Responsabilité du driver** : le `core` ne garantit pas que le `driver` respecte les préconditions de persistance et d'envoi.
- **Pas de parallélisme** : le `core` est séquentiel. Les tâches CPU lourdes doivent être déléguées au `driver`.

{{< /alert >}}

> J'en garde principalement qu'il faut penser la testabilité comme une contrainte dès la première ligne de code. Que séparer qui **décide** et qui **exécute** transforme des bugs impossibles à reproduire en tests déterministes. Que l'approche Sans-IO est applicable partout où la logique complexe et l'IO se mélangent (protocoles réseau, p2p…).

{{< collapse title="Démo : Graft REPL" >}}
Graft fournit un REPL de démo pour exécuter un cluster Raft dans un seul process. On peut inspecter l'état du cluster, changer les membres, soumettre des commandes, etc.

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

{{< /collapse  >}}
