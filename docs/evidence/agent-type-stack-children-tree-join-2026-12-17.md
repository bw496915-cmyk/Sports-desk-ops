# Leaf-M under stack inference → join to data/agent-tree.json — 2026-12-17

Input: the 124 M nodes with zero stack-inferred children from
`agent-type-stack-children-2026-12-17.md`. Join key: trimmed uppercase login (fallback AgentID).
`treeParent` = `data/agent-tree.json.nodes[login].p`; `treeChildren` = every node whose `.p` is that login.

## Classification

| Class              | Count |
| ------------------ | ----: |
| leaf in both       |   122 |
| tree says non-leaf |     1 |
| not in tree        |     1 |

The two exceptions:

- **NOLAMISC2** (Seq 6418, Level 12): stack says leaf; tree parent NOLAME, tree child WCBHR → `tree says non-leaf`.
- **GENUNG** (Seq 7497, Level 14): no login in `data/agent-tree.json` → `not in tree` (level-14 overflow present in GENERAL, absent from tree snapshot).

## All 124 leaf-M nodes with tree join

|  Seq | Level | Name       | treeParent | treeChildren | Classification     |
| ---: | ----: | ---------- | ---------- | ------------ | ------------------ |
| 5199 |     3 | MOOSECS    | BOTMASTER  | []           | leaf in both       |
| 5249 |     4 | CLAUDIO11  | AUSTINPPH2 | []           | leaf in both       |
| 5343 |     5 | ATLSPORTS  | BANKRO11   | []           | leaf in both       |
| 5360 |     4 | GOGO7      | BLAKEPPH3  | []           | leaf in both       |
| 5395 |     3 | BLAKEPPHMA | NOLAPPH    | []           | leaf in both       |
| 5810 |     3 | TOBYPPH    | NOLAPPH    | []           | leaf in both       |
| 5851 |     6 | BLAKECAT   | TESTMA9    | []           | leaf in both       |
| 5853 |     7 | BPBOOK     | BOOKPARTS  | []           | leaf in both       |
| 5855 |     6 | BOOKTRADES | TESTMA9    | []           | leaf in both       |
| 5857 |     7 | 17316CA    | CASHIERMA  | []           | leaf in both       |
| 5858 |     7 | 17543CA    | CASHIERMA  | []           | leaf in both       |
| 5859 |     7 | 17552CA    | CASHIERMA  | []           | leaf in both       |
| 5860 |     7 | 1SKERCA    | CASHIERMA  | []           | leaf in both       |
| 5861 |     7 | 230CA      | CASHIERMA  | []           | leaf in both       |
| 5862 |     7 | 2BAMACA    | CASHIERMA  | []           | leaf in both       |
| 5863 |     7 | 3949CA     | CASHIERMA  | []           | leaf in both       |
| 5864 |     7 | 4708CA     | CASHIERMA  | []           | leaf in both       |
| 5865 |     7 | 5663CA     | CASHIERMA  | []           | leaf in both       |
| 5866 |     7 | 5760CA     | CASHIERMA  | []           | leaf in both       |
| 5867 |     7 | 64620CA    | CASHIERMA  | []           | leaf in both       |
| 5868 |     7 | 886CA      | CASHIERMA  | []           | leaf in both       |
| 5869 |     7 | APPSXCA    | CASHIERMA  | []           | leaf in both       |
| 5870 |     7 | BFMCA      | CASHIERMA  | []           | leaf in both       |
| 5871 |     7 | BOTACCTCA  | CASHIERMA  | []           | leaf in both       |
| 5872 |     7 | BWBHOUSECA | CASHIERMA  | []           | leaf in both       |
| 5873 |     7 | CMCARTHYCA | CASHIERMA  | []           | leaf in both       |
| 5874 |     7 | COINDVLCA  | CASHIERMA  | []           | leaf in both       |
| 5875 |     7 | CUBAAPPSCA | CASHIERMA  | []           | leaf in both       |
| 5876 |     7 | CUBACA     | CASHIERMA  | []           | leaf in both       |
| 5877 |     7 | GIANNIAPCA | CASHIERMA  | []           | leaf in both       |
| 5878 |     7 | GIANNIMACA | CASHIERMA  | []           | leaf in both       |
| 5879 |     7 | ISMGRIAPCA | CASHIERMA  | []           | leaf in both       |
| 5880 |     7 | JAMIECA    | CASHIERMA  | []           | leaf in both       |
| 5881 |     7 | JDOOLSCA   | CASHIERMA  | []           | leaf in both       |
| 5882 |     7 | JFMCA      | CASHIERMA  | []           | leaf in both       |
| 5883 |     7 | LOCKSCA    | CASHIERMA  | []           | leaf in both       |
| 5884 |     7 | MASTERMBCA | CASHIERMA  | []           | leaf in both       |
| 5885 |     7 | MBAPPCA    | CASHIERMA  | []           | leaf in both       |
| 5886 |     7 | MOONLINECA | CASHIERMA  | []           | leaf in both       |
| 5887 |     7 | MV702CA    | CASHIERMA  | []           | leaf in both       |
| 5888 |     7 | NOLAPPHCA  | CASHIERMA  | []           | leaf in both       |
| 5889 |     7 | OUTLAWCA   | CASHIERMA  | []           | leaf in both       |
| 5890 |     7 | REVANAPPCA | CASHIERMA  | []           | leaf in both       |
| 5891 |     7 | REVANMACA  | CASHIERMA  | []           | leaf in both       |
| 5892 |     7 | SAUDIFAMCA | CASHIERMA  | []           | leaf in both       |
| 5893 |     7 | STAR44-ACA | CASHIERMA  | []           | leaf in both       |
| 5894 |     7 | STAR44APCA | CASHIERMA  | []           | leaf in both       |
| 5895 |     7 | TAINOCA    | CASHIERMA  | []           | leaf in both       |
| 5899 |     7 | TONE2XCA   | CASHIERMA  | []           | leaf in both       |
| 5900 |     7 | WAPEXCA    | CASHIERMA  | []           | leaf in both       |
| 5901 |     7 | WCARVERACA | CASHIERMA  | []           | leaf in both       |
| 5927 |    10 | JETWIL50   | JETWIL100  | []           | leaf in both       |
| 6046 |    11 | ANDWEB100  | JOHBAR100  | []           | leaf in both       |
| 6108 |     8 | AUSTINMA   | BOTDEADMA  | []           | leaf in both       |
| 6109 |     8 | BARRET22   | BOTDEADMA  | []           | leaf in both       |
| 6112 |     8 | BBPOSTPPH  | BOTDEADMA  | []           | leaf in both       |
| 6118 |     8 | BELLO3M2   | BOTDEADMA  | []           | leaf in both       |
| 6124 |     8 | BIGPAPI    | BOTDEADMA  | []           | leaf in both       |
| 6128 |     8 | BLAKEGSMA  | BOTDEADMA  | []           | leaf in both       |
| 6132 |     8 | BLEEZYM    | BOTDEADMA  | []           | leaf in both       |
| 6151 |     8 | BRODYHRMA  | BOTDEADMA  | []           | leaf in both       |
| 6162 |    10 | GOO        | MNM        | []           | leaf in both       |
| 6167 |     8 | CCLARKM    | BOTDEADMA  | []           | leaf in both       |
| 6178 |     8 | CHOPHAD    | BOTDEADMA  | []           | leaf in both       |
| 6181 |     8 | CLAUDE     | BOTDEADMA  | []           | leaf in both       |
| 6182 |     8 | COLEM      | BOTDEADMA  | []           | leaf in both       |
| 6184 |     8 | COLIN77    | BOTDEADMA  | []           | leaf in both       |
| 6194 |     9 | CSGRIZZ    | CSGABRIEL  | []           | leaf in both       |
| 6196 |     9 | CSVINICIUS | CSLINUS    | []           | leaf in both       |
| 6197 |     8 | CSMARCUS   | BOTDEADMA  | []           | leaf in both       |
| 6198 |     8 | CSMARIANA  | BOTDEADMA  | []           | leaf in both       |
| 6199 |     8 | CSMIYUKI   | BOTDEADMA  | []           | leaf in both       |
| 6200 |     8 | CSTJ       | BOTDEADMA  | []           | leaf in both       |
| 6202 |     8 | DAKOAUSTMA | BOTDEADMA  | []           | leaf in both       |
| 6204 |     9 | LESLIEMA   | DAKOMA     | []           | leaf in both       |
| 6205 |     8 | DAKOO      | BOTDEADMA  | []           | leaf in both       |
| 6215 |     9 | BOTMASTERN | DEADACCTS  | []           | leaf in both       |
| 6220 |     9 | DD4THEKID  | DEADACCTS  | []           | leaf in both       |
| 6229 |    10 | BEAR11.    | ELFMA      | []           | leaf in both       |
| 6233 |     9 | FATS10     | DEADACCTS  | []           | leaf in both       |
| 6253 |    11 | BIGOWL     | NOLAWALRUS | []           | leaf in both       |
| 6254 |     9 | NOLAROB    | DEADACCTS  | []           | leaf in both       |
| 6263 |     9 | VIPNOLA    | DEADACCTS  | []           | leaf in both       |
| 6280 |     9 | ZZTRACK    | DEADACCTS  | []           | leaf in both       |
| 6290 |    10 | JSONNMM    | ZZZNOLAROB | []           | leaf in both       |
| 6333 |     8 | FICORMA    | BOTDEADMA  | []           | leaf in both       |
| 6349 |     8 | INGESTER   | BOTDEADMA  | []           | leaf in both       |
| 6391 |     8 | MASTERMJ   | BOTDEADMA  | []           | leaf in both       |
| 6408 |     8 | MJAGENT    | BOTDEADMA  | []           | leaf in both       |
| 6410 |     8 | MONDAY     | BOTDEADMA  | []           | leaf in both       |
| 6418 |    12 | NOLAMISC2  | NOLAME     | `WCBHR`      | tree says non-leaf |
| 6423 |     8 | NEWACCOUNT | BOTDEADMA  | []           | leaf in both       |
| 6432 |     8 | NOLAROBPPH | BOTDEADMA  | []           | leaf in both       |
| 6445 |    12 | LVL4MAST   | LVL3MAST   | []           | leaf in both       |
| 6451 |     8 | RETARD12   | BOTDEADMA  | []           | leaf in both       |
| 6455 |     8 | ROLOMASTER | BOTDEADMA  | []           | leaf in both       |
| 6491 |     8 | SQUITO1    | BOTDEADMA  | []           | leaf in both       |
| 6496 |     8 | SUSHIMATFD | BOTDEADMA  | []           | leaf in both       |
| 6513 |     8 | TESTMA     | BOTDEADMA  | []           | leaf in both       |
| 6523 |     8 | VEROMA     | BOTDEADMA  | []           | leaf in both       |
| 6531 |     8 | WHYNOTM    | BOTDEADMA  | []           | leaf in both       |
| 6534 |     8 | ZARKEYMA   | BOTDEADMA  | []           | leaf in both       |
| 6588 |     9 | 12345678CA | AFAMAIN    | []           | leaf in both       |
| 6590 |     9 | AFACA      | AFAMAIN    | []           | leaf in both       |
| 6592 |     9 | AFAMAINCA  | AFAMAIN    | []           | leaf in both       |
| 6600 |     9 | BABYCA     | AFAMAIN    | []           | leaf in both       |
| 6604 |     9 | LINEMATHCA | AFAMAIN    | []           | leaf in both       |
| 6605 |     9 | NAST       | AFAMAIN    | []           | leaf in both       |
| 6606 |     9 | NEWTEST6CA | AFAMAIN    | []           | leaf in both       |
| 6607 |     9 | NICKTESTCA | AFAMAIN    | []           | leaf in both       |
| 6613 |     9 | RAFDAYSPCA | AFAMAIN    | []           | leaf in both       |
| 6626 |     9 | TEST6CA    | AFAMAIN    | []           | leaf in both       |
| 6674 |     7 | OTCDAVOFFC | OTCMA      | []           | leaf in both       |
| 6682 |     7 | OTCJAYBART | OTCMA      | []           | leaf in both       |
| 6693 |     7 | OTCMIKED   | OTCMA      | []           | leaf in both       |
| 6696 |     7 | OTCNMA37   | OTCMA      | []           | leaf in both       |
| 6698 |     7 | OTCONEOFF2 | OTCMA      | []           | leaf in both       |
| 7497 |    14 | GENUNG     | —          | []           | not in tree        |
| 7613 |    11 | BETUSAPPH  | BORATTRASH | []           | leaf in both       |
| 7615 |    11 | BLAKEPPH   | BORATTRASH | []           | leaf in both       |
| 7620 |    11 | HOUSEPU    | BORATTRASH | []           | leaf in both       |
| 7646 |     6 | HOUSEFILLZ | TESTMA9    | []           | leaf in both       |
| 7659 |     7 | JRREF      | VIPALERTS  | []           | leaf in both       |
| 7661 |     1 | SAINTS2009 | —          | []           | leaf in both       |

Note: `leaf in both` means stack says 0 children and the tree has no child pointing to this login.
The tree may still show a parent (all such nodes have one in these 122).
