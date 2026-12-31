+++
title = 'Raft Sans-IO'
date = '2026-12-30'
draft = true
description = ''
tags = ["go", "programmation", "async", "systèmes-distribués"]
toc = true
readingTime = true
+++

En 2022, une époque où les humains écrivaient encore du code à la main, j'avais décidé d'implémenter le protocol Raft en Go. C'était surtout un prétexte pour mettre en oeuvre mon apprentissage du Go et m'attaquer à un sujet qui m'interesse : les systèmes distribués et en particulier le problème du consensus.

J'avais implementé la base du protocole qui se trouve resumé sur la page 4 du [papier](https://raft.github.io/raft.pdf). C'est-à-dire les deux principale fonctionnalitées de raft: **l'election du leader** et la **replication du Raft log**.

J'était globalement satisfait de l'implémentation, même si a posteriori je me suis rendu compte qu'elle était rempli de bugs et de race conditions. Mon regret principale avait été le manque de tests et de garantie que l'implémentation respectait bien le protocole. Le principal défaut de mon implémentation de l'époque est qu'elle n'était pas pensé pour être testé. C'est à dire que le coeur entier faisait des IOs asynchrones (goroutines, appels réseaux, disk etc...) ce qui rendait n'importe quelle tentative de test d'intégration complexe en ce qu'il fallait mocker une partie importante du système.

Depuis cette expérience, j'ai approfondis ma compréhension du Go, du Rust, des systèmes distribués et de l'architecture logicielle. J'ai decidé de reprendre ce sujet en Décembre 2026 avec une idée simple: refaire mon implémentation depuis zero mais en partant d'une architecture pensée pour le test et garantir que mon implémentation respecte les invariants du protocole Raft.

Le sujet de cet article est comment Sans-IO m'a permis de repartir d'une base propre et d'implementer un protocol penser pour etre tester et facile a maintenir.

# 1. Qu'est-ce que Raft ? Qu'est-ce qu'un système distribué ?

Le coeur de l'article n'est pas d'expliquer Raft (je vous renvoie au papier, qui est suffisament explicite pour celui qui veut approfondir), mais quelques rappels sont nécessaires pour que le néophyte comprenne le sujet.

Premièrement, un système distribué est un ensemble de processus indépendants qui communiquent et se coordonnent à travers un réseau. On peut, par exemple, imaginer un groupe de serveurs Linux qui communiquent entre eux.

Deux caractéristiques fondamentales sont à comprendre :

Les processus sont indépendants : ils ne partagent pas de mémoire. Leur seul moyen de communiquer est l'échange de messages via le réseau.

Le réseau est imparfait : les messages peuvent être perdus, dupliqués, retardés ou reçus dans le désordre. Les délais de transmission sont variables et imprévisibles.

---

Plan:

- Expliquer raft dans les grandes lignes / le consensus avec un schema
  - on peut parler du but de raft -> rendre le consensus facile a comprendre et a implementer
  - expliquer que c'est une solution relativement intuitive
  - expliquer les types de fautes et garanties (quorum, byzantine, linearization)
- Ma premiere implementation + frustration
  - Implementation fonctionnelle mais trop complexe a tester car le coeur faisait des IOS, goroutines partout dans le coeur, difficile a étendre et améliorer
- Decouverte de SANS-IO
  - Explication de SANS-io -> approche, avantage, lien vers le site, et pattern tres simplfie
- Raft en Sans-io
  - la fonction step
  - le harness de test
  - le driver pour ajouter la couche IO

1. Pourquoi Raft ? Ouvrir sur 2022, quand apprendre Go passait encore par écrire beaucoup de Go à la main. Raconter pourquoi tu as choisi de réimplémenter Raft pour apprendre le langage et explorer les systèmes distribués.
2. Raft en une minute. Partir d’une commande à appliquer dans le même ordre sur plusieurs machines. Avec un schéma à trois nœuds, montrer comment un leader est élu, réplique son journal et s’appuie sur une majorité. Situer brièvement les garanties et leurs limites, notamment les pannes couvertes, les fautes byzantines et les conditions de linéarisabilité.
3. La version de 2022 et le test qui coince. Ton implémentation couvrait l’élection et la réplication. Pour tester une panne au milieu d’une réplication, il fallait coordonner les goroutines, les timers et le réseau. Introduire ici le scénario que tu reprendras à la fin.
4. La découverte de Sans-I/O. Expliquer l’idée avec une seule ligne de pseudo-code. step(état, événement) → nouvel état, actions. Le cœur décide quoi faire. Le driver lui transmet les événements et exécute les actions. Ajouter le lien vers le site Sans-I/O ici.
5. Le même test après la réécriture. Le harness isole A, lui soumet une commande, puis avance le temps jusqu’à l’élection de B. Il rétablit le réseau et vérifie que la commande d’A n’a été appliquée sur aucun nœud. Quelques lignes de pseudo-code suffisent pour montrer comment le test contrôle l’ordre des événements.
6. Ce que la réécriture t’a appris. Revenir à la motivation du début. En 2022, Raft était un prétexte pour apprendre Go. En 2026, c’est devenu un moyen d’apprendre à concevoir un système distribué dont tu peux rejouer les pannes.
