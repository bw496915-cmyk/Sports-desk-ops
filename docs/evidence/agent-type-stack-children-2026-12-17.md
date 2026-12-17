# AgentType vs stack-inferred children — 2026-11-05 snapshot

Question: for every `GENERAL` row, does AgentType align with the level-order (stack) tree?

## Method

- Input: `scratch/raw-f402-list-agents.json` → `GENERAL` 2,469 rows. It has AgentID, Login, Level, AgentType, SeqNumber.
- `parsePortalGeneralRows()` then `buildAgentTreeFromGeneral(general, 64)` — maxLevel 64 includes the 191 overflow rows that the default maxLevel 12 tree omits.
- Join back by trimmed uppercase AgentID. `children = node.children.length + node.overflowCount`.

## Result (assertion)

|        AgentType | nodes | children>0 |      rate | children==0 |       rate |
| ---------------: | ----: | ---------: | --------: | ----------: | ---------: |
| M (Master Agent) |   630 |        506 | **80.3%** |         124 |      19.7% |
|        A (Agent) | 1,839 |          0 |  **0.0%** |       1,839 | **100.0%** |

**A → children==0 is 100.0% (assert holds; zero exceptions).**
**M → children>0 is 80.3% (506/630) — not universal: 124 M nodes have zero children.**

For comparison, the default maxLevel-12 tree (2,278 nodes) has M 597 / 474 with children (79.4%) and A 1,681 / 0.

### M leaves by Level

| Level | count |
| ----: | ----: |
|     1 |     1 |
|     3 |     3 |
|     4 |     2 |
|     5 |     1 |
|     6 |     3 |
|     7 |    49 |
|     8 |    34 |
|     9 |    19 |
|    10 |     4 |
|    11 |     5 |
|    12 |     2 |
|    14 |     1 |

### Exceptions — M nodes with zero stack-inferred children (124)

|  Seq | Level | AgentID / Login |
| ---: | ----: | --------------- |
| 5199 |     3 | MOOSECS         |
| 5249 |     4 | CLAUDIO11       |
| 5343 |     5 | ATLSPORTS       |
| 5360 |     4 | GOGO7           |
| 5395 |     3 | BLAKEPPHMA      |
| 5810 |     3 | TOBYPPH         |
| 5851 |     6 | BLAKECAT        |
| 5853 |     7 | BPBOOK          |
| 5855 |     6 | BOOKTRADES      |
| 5857 |     7 | 17316CA         |
| 5858 |     7 | 17543CA         |
| 5859 |     7 | 17552CA         |
| 5860 |     7 | 1SKERCA         |
| 5861 |     7 | 230CA           |
| 5862 |     7 | 2BAMACA         |
| 5863 |     7 | 3949CA          |
| 5864 |     7 | 4708CA          |
| 5865 |     7 | 5663CA          |
| 5866 |     7 | 5760CA          |
| 5867 |     7 | 64620CA         |
| 5868 |     7 | 886CA           |
| 5869 |     7 | APPSXCA         |
| 5870 |     7 | BFMCA           |
| 5871 |     7 | BOTACCTCA       |
| 5872 |     7 | BWBHOUSECA      |
| 5873 |     7 | CMCARTHYCA      |
| 5874 |     7 | COINDVLCA       |
| 5875 |     7 | CUBAAPPSCA      |
| 5876 |     7 | CUBACA          |
| 5877 |     7 | GIANNIAPCA      |
| 5878 |     7 | GIANNIMACA      |
| 5879 |     7 | ISMGRIAPCA      |
| 5880 |     7 | JAMIECA         |
| 5881 |     7 | JDOOLSCA        |
| 5882 |     7 | JFMCA           |
| 5883 |     7 | LOCKSCA         |
| 5884 |     7 | MASTERMBCA      |
| 5885 |     7 | MBAPPCA         |
| 5886 |     7 | MOONLINECA      |
| 5887 |     7 | MV702CA         |
| 5888 |     7 | NOLAPPHCA       |
| 5889 |     7 | OUTLAWCA        |
| 5890 |     7 | REVANAPPCA      |
| 5891 |     7 | REVANMACA       |
| 5892 |     7 | SAUDIFAMCA      |
| 5893 |     7 | STAR44-ACA      |
| 5894 |     7 | STAR44APCA      |
| 5895 |     7 | TAINOCA         |
| 5899 |     7 | TONE2XCA        |
| 5900 |     7 | WAPEXCA         |
| 5901 |     7 | WCARVERACA      |
| 5927 |    10 | JETWIL50        |
| 6046 |    11 | ANDWEB100       |
| 6108 |     8 | AUSTINMA        |
| 6109 |     8 | BARRET22        |
| 6112 |     8 | BBPOSTPPH       |
| 6118 |     8 | BELLO3M2        |
| 6124 |     8 | BIGPAPI         |
| 6128 |     8 | BLAKEGSMA       |
| 6132 |     8 | BLEEZYM         |
| 6151 |     8 | BRODYHRMA       |
| 6162 |    10 | GOO             |
| 6167 |     8 | CCLARKM         |
| 6178 |     8 | CHOPHAD         |
| 6181 |     8 | CLAUDE          |
| 6182 |     8 | COLEM           |
| 6184 |     8 | COLIN77         |
| 6194 |     9 | CSGRIZZ         |
| 6196 |     9 | CSVINICIUS      |
| 6197 |     8 | CSMARCUS        |
| 6198 |     8 | CSMARIANA       |
| 6199 |     8 | CSMIYUKI        |
| 6200 |     8 | CSTJ            |
| 6202 |     8 | DAKOAUSTMA      |
| 6204 |     9 | LESLIEMA        |
| 6205 |     8 | DAKOO           |
| 6215 |     9 | BOTMASTERN      |
| 6220 |     9 | DD4THEKID       |
| 6229 |    10 | BEAR11.         |
| 6233 |     9 | FATS10          |
| 6253 |    11 | BIGOWL          |
| 6254 |     9 | NOLAROB         |
| 6263 |     9 | VIPNOLA         |
| 6280 |     9 | ZZTRACK         |
| 6290 |    10 | JSONNMM         |
| 6333 |     8 | FICORMA         |
| 6349 |     8 | INGESTER        |
| 6391 |     8 | MASTERMJ        |
| 6408 |     8 | MJAGENT         |
| 6410 |     8 | MONDAY          |
| 6418 |    12 | NOLAMISC2       |
| 6423 |     8 | NEWACCOUNT      |
| 6432 |     8 | NOLAROBPPH      |
| 6445 |    12 | LVL4MAST        |
| 6451 |     8 | RETARD12        |
| 6455 |     8 | ROLOMASTER      |
| 6491 |     8 | SQUITO1         |
| 6496 |     8 | SUSHIMATFD      |
| 6513 |     8 | TESTMA          |
| 6523 |     8 | VEROMA          |
| 6531 |     8 | WHYNOTM         |
| 6534 |     8 | ZARKEYMA        |
| 6588 |     9 | 12345678CA      |
| 6590 |     9 | AFACA           |
| 6592 |     9 | AFAMAINCA       |
| 6600 |     9 | BABYCA          |
| 6604 |     9 | LINEMATHCA      |
| 6605 |     9 | NAST            |
| 6606 |     9 | NEWTEST6CA      |
| 6607 |     9 | NICKTESTCA      |
| 6613 |     9 | RAFDAYSPCA      |
| 6626 |     9 | TEST6CA         |
| 6674 |     7 | OTCDAVOFFC      |
| 6682 |     7 | OTCJAYBART      |
| 6693 |     7 | OTCMIKED        |
| 6696 |     7 | OTCNMA37        |
| 6698 |     7 | OTCONEOFF2      |
| 7497 |    14 | GENUNG          |
| 7613 |    11 | BETUSAPPH       |
| 7615 |    11 | BLAKEPPH        |
| 7620 |    11 | HOUSEPU         |
| 7646 |     6 | HOUSEFILLZ      |
| 7659 |     7 | JRREF           |
| 7661 |     1 | SAINTS2009      |

Since these are level-order stack-inferred children, not portal-parser parents, this is evidence about the stack heuristic + AgentType semantics — **not** authority for masterAgent.
