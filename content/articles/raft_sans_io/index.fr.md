+++
title = 'Raft Sans-IO'
date = '2026-12-30'
draft = true
description = ''
tags = ["go", "programmation", "async", "systèmes-distribués"]
+++

En 2022, une époque où les humains écrivaient encore du code à la main et à laquelle apprendre un nouveau language de programmation demandait un certain effort, j'avais décidé de réimplémenter Raft en Go.

C'était surtout un prétexte pour mettre en oeuvre mon apprentissage du Go et m'attaquer a un sujet qui m'interesse : les systèmes distribués.

J'avais implementé la base du protocole qui se trouve resume sur la page X du papier. C'est-à-dire les deux principale fonctionnalite de raft: 1) L'election du leader, 2) la replication du Raft log.

A ce moment je me dit que Raft, et le consensus, n'est peut etre pas clair pour vous. Alors prenons une minute pour expliquer de quoi il s'agit et pourquoi c'est interessant.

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
