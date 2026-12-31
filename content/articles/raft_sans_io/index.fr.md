+++
title = 'Raft Sans-IO'
date = '2026-12-30'
draft = true
description = ''
tags = ["go", "programmation", "async", "systèmes-distribués"]
toc = true
readingTime = true
+++

En 2022, à une époque où les humains écrivaient encore du code à la main, j'avais décidé d'implémenter le protocole Raft en Go. C'était surtout un prétexte pour mettre en pratique mon apprentissage du Go et m'attaquer à un sujet qui m'intéressait : les systèmes distribués, et plus particulièrement le problème du consensus.

J'avais implémenté les bases du protocole, résumées à la page 4 du [papier original](https://raft.github.io/raft.pdf). C'est-à-dire les deux fonctionnalités principales de Raft : **l'élection du leader** et **la réplication du log**.

A posteriori, je me suis rendu compte que cette implémentation était truffée de bugs et de race conditions. Mon principal regret était le manque de tests et, plus généralement, le manque de garanties quant au respect du protocole.

Avec le recul, je pense qu'implémenter un protocole ne consiste pas seulement à écrire du code qui en suit la spécification. Il faut aussi être capable de montrer que c'est bien le cas. La couverture de tests, le fuzzing, les tests de propriétés ou encore les preuves formelles sont autant de moyens d'y parvenir. En réalité, je pense que ces deux aspects sont tout aussi importants : implémenter le protocole et s'assurer, autant que possible, que l'implémentation est correcte.

Le principal défaut de mon implémentation de l'époque était qu'elle n'avait pas été pensée pour être testée. Le cœur du protocole était entièrement mêlé à des opérations d'I/O asynchrones (goroutines, appels réseau, accès disque, etc.). Cela rendait toute tentative de test d'intégration complexe, puisqu'il fallait mocker une partie importante du système.

Depuis cette expérience, j'ai approfondi ma compréhension de Go, de Rust, des systèmes distribués et de l'architecture logicielle. J'ai donc décidé de reprendre ce sujet en décembre 2026, avec une idée simple : repartir de zéro, mais cette fois avec une architecture pensée dès le départ pour faciliter les tests et vérifier que l'implémentation respecte les invariants du protocole Raft.

{{< alert type="info"  >}}
Le sujet de cet article est de montrer comment l'approche [Sans-IO](https://sans-io.readthedocs.io/) m'a permis de repartir sur des bases saines et d'implémenter un protocole pensé pour être testable et facile à maintenir.
{{< /alert >}}

[Le code est disponible ici.](https://github.com/margynn/Graft)

---

<br/>

# 1. Qu'est-ce que Raft ? Qu'est-ce qu'un système distribué ?

Le sujet de cet article n'est pas d'expliquer Raft en détail. Pour cela, je vous renvoie directement au papier original, qui est suffisamment clair et accessible. Néanmoins, quelques rappels seront utiles pour comprendre la suite.

Premièrement:

> Un système distribué est un ensemble de processus indépendants qui communiquent et se coordonnent à travers un réseau.

On peut, par exemple, imaginer un groupe de serveurs Linux qui communiquent entre eux. Deux caractéristiques pour les définir :

1. **Les processus sont indépendants** : ils ne partagent pas de mémoire. Leur seul moyen de communiquer est l'échange de messages via le réseau.
2. **Le réseau est imparfait** : les messages peuvent être perdus, dupliqués, retardés ou reçus dans le désordre. Les délais de transmission sont variables et imprévisibles.

Deuxièmement, c'est dans ce contexte qu'intervient le problème du **consensus**.

> Comment faire en sorte que plusieurs processus indépendants s'accordent sur une même décision, alors même que certains peuvent tomber en panne et que le réseau ne garantit ni la livraison ni les délais de transmission des messages ?

C'est précisément le problème que cherche à résoudre Raft. Le consensus joue un rôle important dans la construction de systèmes distribués robustes. Il permet à un groupe de processus de s'accorder sur une même décision et de maintenir un état cohérent malgré les pannes de certains membres.

Un algorithme de consensus doit garantir trois propriétés fondamentales :

1. **Validity** : la décision prise doit être une valeur qui a été proposée par un processus du groupe.
2. **Agreement** : tous les processus qui prennent une décision doivent prendre la même.
3. **Termination** : tout processus correct finit par prendre une décision.

{{< collapse title="Prenons un exemple" >}}

On considère trois serveurs : A, B et C. Ils doivent se mettre d'accord sur une valeur, par exemple `x = 42`. Les propriétés du consensus sont alors les suivantes :

- **Validity** : si les serveurs décident `x = 42`, cette valeur doit avoir été proposée par au moins un serveur.
- **Agreement** : si A décide `x = 42`, B et C ne peuvent pas décider d'une valeur différente.
- **Termination** : chaque serveur qui fonctionne correctement finit par prendre une décision.

Dans le cas de Raft, un groupe de `2N+1` serveurs peut tolérer jusqu'à `N` pannes. Sans entrer dans les détails, Raft suppose uniquement des pannes dites _non-byzantines_ : les membres du groupe respectent le protocole, mais peuvent tomber en panne ou devenir injoignables. Aucun serveur ne cherche volontairement à tromper les autres en envoyant des messages malicieux.

{{< imgproc "meme.jpg" Fit "400x400" center />}}
{{< /collapse >}}

---

<br/>

# 2. Le problème de mon implémentation de 2022

Mon implémentation de 2022 tournait autour d'une structure `Node`, qui contenait l'état Raft (terme, log, rôle, etc.) et une poignée de channels servant de signaux. Une boucle principale réagissait aux timers et à ces signaux, en lançant chaque traitement dans une goroutine :

```go
func run(node) {
    loop {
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

Le problème est visible : **la logique du protocole, les décisions de Raft, est éparpillée entre la boucle principale, les handlers réseau et les goroutines du leader.** Chaque décision déclenche des effets de bord (disque, timer, réseau) de manière asynchrone, et l'état est modifié de manière concurrente depuis plusieurs goroutines. Le résultat dépend donc de l'horloge, du réseau et de l'ordonnanceur de Go.

Pour la suite, définissons un scénario que nous allons essayer de tester avec les deux implémentations.

```md
Scenario:

1. A est leader et reçoit une commande.
2. A perd la connexion avec le reste du cluster avant de répliquer la commande.
3. B est élu leader.
4. A retrouve le réseau.

Objectif: La commande reçue par A n'a pas été appliquée.
```

Avec cette architecture, tester ce scénario implique de démarrer trois nœuds avec de vrais serveurs gRPC, de couper le réseau de A au bon moment, d'attendre qu'une élection aléatoire aboutisse avec des `sleep`, puis d'inspecter un état encore modifié par plusieurs goroutines. Un test lent, instable, et impossible à rejouer à l'identique.

---

<br/>

# 3. Sans-IO : séparer le protocole de ses effets de bord

C'est le cœur conceptuel de l'article.

- Présenter le principe de Sans-IO.
- Introduire le modèle input → output.
- Expliquer la séparation entre le Core et le Driver.
- Montrer ce que contient chacun.

- Pourquoi cette séparation rend le comportement déterministe.
- Pourquoi elle facilite les tests sans mocks ni infrastructure réseau.

Tu peux aussi introduire ici le fait que le Core n'a aucune connaissance du temps réel : il reçoit simplement des événements représentant le passage du temps.

---

<br/>

# 4. Tester Raft sans IO

C'est probablement la partie la plus intéressante de l'article. Il faut montrer le bénéfice concret plutôt que simplement l'affirmer.

Reprendre exactement le scénario de la section 2.

- Créer trois instances du Core.
- Contrôler explicitement les messages échangés entre les nœuds.
- Contrôler l'avancement du temps.
- Isoler A du reste du cluster.
- Faire élire B.
- Rétablir le réseau.
- Vérifier les invariants et l'état final du cluster.
  Montrer quelques extraits de code Go, notamment le harness de test.

Tu peux ensuite élargir sur les stratégies de test rendues possibles :

- Tests unitaires déterministes.
- Tests de propriétés et invariants.
- Fuzzing des séquences d'événements.
- Simulation de pertes, duplications et réordonnancement de messages.
- Tests de scénarios de panne complexes.
  L'idée est de montrer que tu ne testes plus seulement des fonctions, mais que tu peux explorer des comportements du protocole.
