# dev-team-kit

Claude Code 서브에이전트로 만든 개발팀 BOT 세트입니다. 책임자 BOT(메인 세션) 1명과 역할 BOT 8명(기획, 아키텍처, 디자인, 개발, QA, 보안, 운영, 문서 반영)이 단계별로 협업합니다.

- 어느 프로젝트에나 명령 한 줄로 설치하고, 같은 명령으로 업데이트합니다.
- 프로젝트마다 다른 점은 설정 파일 하나(`.claude/team/profile.md`)에만 둡니다.
- 설치한 파일은 프로젝트에 커밋하므로 로컬 세션과 클라우드 세션이 똑같이 동작합니다. (클라우드 세션은 플러그인과 `~/.claude`를 읽지 않습니다.)
- 관찰 서버([agent-observer](https://github.com/winterairy/agent-observer))로 BOT 활동과 토큰 사용량을 보낼 수 있습니다.

## 설치와 업데이트

프로젝트 루트에서 실행합니다. Node.js 20 이상이 필요합니다.

```bash
npx --yes github:winterairy/dev-team-kit install
```

저장소를 받아 두고 실행해도 됩니다.

```bash
node ../dev-team-kit/bin/cli.mjs install --target .
```

- `--dry-run`: 바뀔 내용만 보여 줍니다.
- `--force`: 직접 수정한 kit 파일도 덮어씁니다.
- `--statusline=wrap|skip`: [플랜 사용량 statusLine](#플랜-사용량-statusline) 참고.

설치 후:
1. Claude Code에서 `/team-init`을 실행합니다. 저장소를 읽고 `profile.md` 초안을 만든 뒤 승인을 받습니다.
2. 바뀐 `.claude/` 파일을 커밋합니다.

업데이트할 때도 같은 명령을 다시 실행합니다. 설치 기록(`.claude/team/.kit-manifest.json`)을 보고 다음처럼 처리합니다.

| 경우 | 처리 |
|---|---|
| kit가 설치한 뒤 바뀌지 않은 파일 | 새 버전으로 갱신 |
| 직접 수정한 kit 파일 | 건너뜀 (`--force`로 덮어쓰기) |
| kit 밖에서 만든 같은 이름의 파일 | 건너뜀 |
| `profile.md` | 절대 건드리지 않음 |
| `.claude/settings.json` | 기존 내용 유지, kit의 hook만 교체하고 거부 규칙 추가 |
| 새 버전에서 빠진 파일 | 수정하지 않았으면 삭제, 수정했으면 유지 |

## 사용법

```
/task 책 프로젝트 저장·열기 기능 (TASK-01)
/task HANDOFF.md 읽고 이어서 진행
```

`/task`로 시작한 대화에서만 메인 세션이 책임자 BOT이 됩니다. 평소 대화에는 영향을 주지 않습니다. 특정 BOT만 쓰려면 "security 에이전트로 src/main 점검해줘"처럼 부르면 됩니다.

### 진행 단계

```
기획 → 설계 → ★승인1 → 디자인 명세 → (★디자인 승인) → 개발
  → 검증(QA + 보안 + 디자인 리뷰 동시) → 운영 → (보안 재검토) → 문서 반영 → ★승인2 → 완료
```

- 단계는 과업 크기가 아니라 무엇을 건드리는지로 고릅니다. 개발과 QA는 항상 거칩니다. 기준은 `kit/team/process.md`에 있습니다.
- 의존성·보안 패치만 하는 과업은 개발 → QA → 보안 → 승인2로 짧게 갑니다.
- 반려 후 재작업은 단계마다 최대 3회입니다.
- 승인 요청은 휴대폰에서 읽어도 판단할 수 있게 짧게 씁니다.
- 승인 지점과 검증 통과 후 상태 파일과 산출물을 커밋합니다(클라우드 컨테이너가 사라져도 남도록).
- 최종 보고에는 검증한 환경과 "사용자가 직접 확인할 항목"이 들어갑니다.

### BOT

| BOT | 파일 | 모델 | 쓰기 범위 |
|---|---|---|---|
| 기획 | `agents/planner.md` | 메인 세션 모델 | 문서만 |
| 아키텍처 | `agents/architect.md` | 메인 세션 모델 | 문서만 |
| 디자인 | `agents/designer.md` | 메인 세션 모델 | 디자인 기준 문서, 산출물·보고서 폴더 |
| 개발 | `agents/developer.md` | 메인 세션 모델 | 코드. 기능 단위 커밋, push 안 함 |
| QA | `agents/qa.md` | 메인 세션 모델 | 테스트 코드와 설정만 |
| 보안 | `agents/security.md` | 메인 세션 모델 | 보안 보고서만 (읽기 전용) |
| 운영 | `agents/devops.md` | **haiku** (profile의 `배포 > 구조 상태`가 `새로 구성 필요`이거나 구조를 바꾸는 과업이면 책임자가 sonnet으로 부름) | 빌드·배포·CI 설정. 실제 배포 안 함 |
| 문서 반영 | `agents/scribe.md` | **haiku** | 구현 범위 문서와 Task 체크 상태만. 판단이 필요하면 멈추고 보고 |

- 사용량을 줄이려고 정리 작업과 정해진 구조 안의 운영 작업만 haiku로 돌립니다. 결과가 부족하면 에이전트 파일의 `model` 한 줄을 지우거나 바꾸면 됩니다.
- 책임자가 Agent 도구로 BOT을 부를 때 `model`을 넘기면 에이전트 파일의 값보다 우선합니다.
- 역할 BOT의 도구 목록에는 Agent가 없어 다른 BOT을 부르지 않습니다. 조율은 책임자만 합니다.
- BOT 설명(description)은 "`/task` 진행 중 책임자가 배정한다"로 좁혀서, 평소 대화에서 Claude가 알아서 BOT에게 일을 넘기지 않게 했습니다.

### 책임자의 말투 (caveman)
`/task`를 시작하면 책임자가 [caveman](https://github.com/JuliusBrussee/caveman) 스킬을 불러, 사용자에게 하는 말을 짧게 줄입니다. 산출물은 경로, 판정, 바뀐 결정, 사용자가 할 일만 말하고 내용을 다시 풀어 쓰지 않습니다.
- 언어는 그대로입니다(한국어 프로젝트면 한국어).
- 승인 요청, 선택지, 보안 경고, 되돌릴 수 없는 작업 확인은 온전한 문장으로 씁니다.
- BOT에게 주는 지시와 파일로 남는 것(문서, 보고서, 커밋 메시지)에는 적용하지 않습니다.
- 줄어드는 것은 책임자의 출력 토큰입니다. 전체 사용량에서의 비중은 크지 않을 수 있습니다.
- 스킬 파일은 `kit/skills/caveman/`에 원본 그대로 들어 있습니다(Apache-2.0, `LICENSE`와 `NOTICE` 포함).

플랫폼별 점검표(`kit/team/checklists/`)는 profile에 적은 것만 읽습니다.
- 보안: `security-web`, `security-electron`, `security-node-cli`
- 배포: `release-vercel`, `release-electron-builder`, `release-npm-package`, `release-docker`

## 실제로 막는 것

지시문과 달리 Claude가 실행할 수 없게 두 겹으로 막습니다.

1. **`.claude/settings.json`의 거부 규칙**: 명령 문자열의 앞부분이 같은 정해진 형태만 막습니다.
2. **guard hook** (`.claude/team/guard/guard.mjs`, Bash 명령마다 실행): 명령을 단어로 나눠 실제로 무엇을 하려는지 보고 막습니다. 거부 규칙이 놓치는 형태를 이쪽이 잡습니다. 예를 들어 지금 브랜치가 main일 때의 `git push`(인자 없음)는 거부 규칙에 걸리지 않지만 guard는 막습니다.

막는 것:
- **push**: 강제 push(`--force`, `-f`, `--force-with-lease`, `+refspec`), `--all`·`--mirror`·와일드카드 push, 태그 push, 기본 브랜치로의 push. 기본 브랜치는 `main`, `master`, profile의 "기본 브랜치", 저장소의 `origin/HEAD`입니다. `git push`나 `git push origin HEAD`는 지금 브랜치를 보고 판단하고, `git -C`와 `cd`도 따라갑니다.
- **병합·릴리스**: `gh pr merge`, `gh release create`, 그리고 같은 일을 하는 `gh api`(PR 병합·자동 병합, 브랜치 병합, 릴리스 생성, 기본 브랜치·태그 ref 변경, 브랜치를 지정하지 않은 contents 쓰기)와 GraphQL mutation
- **배포·게시**: `vercel --prod`·`promote`·`rollback`, `npm`·`pnpm`·`yarn`·`bun publish`, `electron-builder --publish`. `npx`·`pnpm dlx`로 돌려도, `bash -c`·`eval`·`$(…)` 안에 넣어도 찾습니다.

막지 않는 것: 작업 브랜치로의 push, PR 만들기와 수정(`gh pr create`, `gh api … pulls`), 작업 브랜치에 대한 API 쓰기, 미리보기 배포(`vercel`·`vercel deploy`), 읽기 명령. 명령 안에 문자열로 들어 있는 `git push origin main`(커밋 메시지, heredoc, `echo`)도 명령이 아니므로 막지 않습니다.

막히면 Claude는 이유를 받고 사용자에게 알립니다. 승인 뒤의 병합과 배포는 사용자가 직접(GitHub 화면, 본인 터미널) 합니다. 직접 하게 하려면 사용자가 `DEV_TEAM_KIT_GUARD=off`를 설정하고 Claude Code를 시작하면 guard가 아무것도 막지 않습니다. 거부 규칙은 그대로 남습니다.

**한계**: 사고를 줄이는 안전장치이지 보안 경계가 아닙니다.
- 스크립트 파일, 다른 언어(`python`, `node`로 API 호출), 다른 도구로 같은 일을 하는 것은 막지 못합니다.
- 태그 이름만 지정한 push(`git push origin v1.0.0`)는 브랜치와 구별하지 못해 막지 않습니다. `--tags`와 `refs/tags/…`는 막습니다.
- Windows에서 Claude Code가 Bash 대신 PowerShell 도구를 쓰면 guard가 실행되지 않습니다.
- 분석에 실패하거나 지금 브랜치를 알 수 없으면(분리된 HEAD 등) 막지 않습니다.
- 여러 저장소를 붙인 클라우드 세션과 Projects 스레드에서는 저장소의 hook과 거부 규칙이 모두 적용되지 않습니다.

## 관찰 서버 연결

설치하면 모든 hook 이벤트에서 `.claude/team/observe/observe.mjs`가 비동기로 실행됩니다. `AGENT_OBSERVER_URL`이 없으면 아무것도 하지 않습니다.

**보내는 것**: 이벤트 이름, 세션·에이전트 ID, 에이전트 종류, 도구 이름, 스킬 이름, 호출한 서브에이전트 종류, 알림 종류, 토큰 합계, 저장소 이름과 브랜치.
**보내지 않는 것**: 프롬프트, 응답 메시지, 도구 입력·출력 내용, 파일 내용.

### 클라우드 세션
클라우드 환경 설정(세션 제목 옆 환경 메뉴 → Edit)에서:
1. 환경 변수: `AGENT_OBSERVER_URL=https://<관찰 서버 주소>`
2. Network secrets: 관찰 서버 호스트에 `Authorization: Bearer <토큰>` 추가. 프록시가 요청에 붙여 주므로 스크립트와 저장소에는 토큰이 남지 않습니다.

### 로컬 세션
셸 환경 변수로 `AGENT_OBSERVER_URL`과 `AGENT_OBSERVER_TOKEN`을 설정합니다.

### 문제 확인
- `AGENT_OBSERVER_DEBUG=1`: 보낼 내용을 stderr로 출력
- `AGENT_OBSERVER_DISABLE=1`: 끄기

## 플랜 사용량 statusLine

Claude 구독 플랜의 5시간·주간 한도 사용률을 관찰 서버로 보냅니다. 이 값은 hook에는 없고 statusLine 명령의 입력(`rate_limits`)에만 들어오므로 `.claude/team/observe/statusline.mjs`를 statusLine으로 등록합니다.

- **구독 계정만**: `rate_limits`는 claude.ai Pro·Max·Ultra 구독자에게만, 그리고 세션의 첫 응답 이후에만 들어옵니다. API 키로 쓰면 아무것도 보내지 않습니다.
- **보내는 것**: `five_hour`·`seven_day` 각각의 `used_percentage`, `resets_at`, 보낸 시각, 클라우드 세션 여부. 작업 폴더, 세션 ID, transcript 경로, 모델, 비용은 보내지 않습니다.
  ```json
  { "v": 1, "ts": "2026-11-11T10:00:01.234Z", "remote": false,
    "rate_limits": { "five_hour": { "used_percentage": 42, "resets_at": 1794398400 },
                     "seven_day": { "used_percentage": 13, "resets_at": 1794700800 } } }
  ```
- **보내는 곳**: `POST {AGENT_OBSERVER_URL}/api/plan-usage/report`. 환경 변수는 hook과 같습니다(`AGENT_OBSERVER_URL`, `AGENT_OBSERVER_TOKEN`, `AGENT_OBSERVER_DISABLE`, `AGENT_OBSERVER_DEBUG`).
- **보내는 간격**: 값이 바뀌었을 때만, 같은 PC에서 최대 1분에 1회 시도합니다. 상태는 임시 폴더의 `dev-team-kit-observe/plan-usage.json`에 둡니다.
  - **서버가 받은 값만 "보낸 값"으로 기록합니다.** 서버가 2xx로 답했을 때만 `lastSent`를 남기고, 시도 시각은 `lastAttemptAt`에 따로 남깁니다.
  - **실패하면 1분 뒤 같은 값을 다시 시도합니다.** 서버가 꺼져 있거나(연결 거부), 막 켜지는 중이라 5초 안에 답하지 않거나, 401·4xx·5xx로 답하면 기록이 남지 않으므로 다음 실행(1분 뒤부터)에서 다시 보냅니다. 서버를 Claude Code보다 늦게 켜도 켜진 뒤 첫 실행에서 반영됩니다.
  - **서버가 이미 받은 값은 다시 보내지 않습니다.** 시간이 얼마나 지나도 같습니다. 그래서 서버 데이터를 지우면(`.data` 초기화, DB 교체) 사용률이 바뀔 때까지 서버는 값이 없습니다. 그럴 때는 `plan-usage.json`을 지우면 다음 작업 때 다시 보냅니다.
  - 멈춘 동안(아래)에는 재시도도 하지 않습니다. 다음 작업 때 다시 시도합니다.
  - 0.1.5 이전의 상태 파일(v1)은 그대로 읽습니다. 다음 시도 때 v2로 바뀝니다.
- **토큰을 명령줄에 남기지 않음**: curl에는 설정을 stdin으로 넘깁니다(`curl … -K -`). 토큰과 본문이 프로세스 목록(`ps`)에 보이지 않습니다. hook(`observe.mjs`)도 같습니다.
- **작업 중일 때만 동작**: 세션마다 받은 입력을 직전 실행과 비교합니다. 같으면 "멈춤"으로 보고, 기존 statusLine 명령을 실행하지 않고 직전 출력을 그대로 보여 주며 보내지도 않습니다. 입력이 바뀌면(응답이 오거나 모드가 바뀌는 등) 바로 재개합니다.
  - 비교에서 빼는 필드: `cost.total_duration_ms`(세션 경과 시간). Claude Code 2.1.322에서 한가한 동안 바뀌는 필드는 이것 하나였습니다. 나머지는 키를 정렬한 JSON 전체를 비교합니다.
  - 이유: `rate_limits`는 API 응답 때 갱신됩니다. 한가할 때 다시 읽어도 같은 옛 값이고, 다른 세션이 일해도 이 세션의 값은 바뀌지 않았습니다.
  - 세션별 상태는 임시 폴더의 `dev-team-kit-observe/statusline-sessions/`에 둡니다. 입력의 해시와 직전 출력만 저장하고(권한 0600), 입력 원문은 저장하지 않습니다. 24시간 넘은 파일은 지웁니다.
- **멈춘 동안 생기는 일**
  - 감싼 기존 statusLine의 출력이 갱신되지 않습니다. 시계, 경과 시간처럼 시간에 따라 바뀌는 내용은 멈춰 보이다가 다음 작업 때 갱신됩니다.
  - 한가한 동안 다른 PC나 claude.ai에서 쓴 사용량은 이 세션이 다음에 작업할 때까지 반영되지 않습니다.
- **진단**: `AGENT_OBSERVER_DEBUG=1`이면 임시 폴더의 `dev-team-kit-observe/`에 두 가지를 남깁니다. 평소에는 기록하지 않습니다. 아래 "`/usage`와 값이 다를 때"를 보세요.
  - `statusline-debug.log`: JSON 한 줄씩. 공유해도 되는 진단 기록입니다(`rate_limits`와 판정만, 입력 원문·작업 폴더·transcript 경로 없음. 권한 0600, 256KB를 넘으면 비우고 다시 시작).
    - `{"t", "kind":"run", "paused", "rl":{"five_hour":{"p","r"}, "seven_day":{"p","r"}}}`: Claude Code가 스크립트를 부를 때마다(멈춘 실행도). `p`는 사용률, `r`은 초기화 시각(Unix 초)
    - `{"t", "kind":"decision", "send", "reason"}`: 전송 판단. `reason`은 `first`(서버가 받은 값이 없음), `changed`, `unchanged`(서버가 받은 값과 같음), `interval`(마지막 시도 후 1분 안), `lock`(다른 세션이 시도 중), `no-windows`, `no-url`, `disabled`
    - `{"t", "kind":"send", "status", "curlExit", "ms"}`: 전송 결과. `status`는 HTTP 상태, 응답이 없으면 0(`curlExit` 7은 연결 거부, 28은 시간 초과). curl이 없어 fetch로 보낸 경우 `curlExit`는 null
  - `statusline-stdin-<세션 키>.log`: 받은 입력 원문입니다. 작업 폴더 경로가 들어 있으니 공유하지 말고 진단이 끝나면 지우세요.
- **화면을 막지 않음**: 전송은 분리된 자식 프로세스가 하고, 상태 줄 출력은 전송을 기다리지 않습니다. 어떤 오류가 나도 exit 0입니다.

### `/usage`와 값이 다를 때

관찰 서버에 보이는 값은 Claude Code가 API 응답 때 상태 줄에 넘겨주는 `rate_limits`입니다. `/usage`는 그 순간 새로 조회하므로 두 값이 다를 수 있습니다. 어디서 늦어지는지 아래 순서로 가립니다.

**준비**
1. 프로젝트의 `.claude/settings.local.json`에 `"env": { "AGENT_OBSERVER_DEBUG": "1" }`을 넣습니다. 세션을 다시 시작하지 않아도 반영됩니다.
2. 로그 위치:
   - Windows PowerShell
     ```powershell
     $d = "$env:TEMP\dev-team-kit-observe"
     Get-Content "$d\statusline-debug.log" -Tail 20
     Get-Content "$d\plan-usage.json"
     ```
   - macOS·Linux
     ```bash
     d="${TMPDIR:-/tmp}/dev-team-kit-observe"; tail -n 20 "$d/statusline-debug.log"; cat "$d/plan-usage.json"
     ```
3. 서버 값은 관찰 화면의 플랜 사용량(마지막 측정 시각 포함)에서 봅니다.

**측정** (같은 시각에 모아 3번 이상)
1. 메시지를 하나 보내 응답이 끝나게 합니다.
2. 바로 `/usage`를 실행해 값과 시각 `U`를 적습니다.
3. `statusline-debug.log`의 마지막 `run` 줄의 `rl`과 시각 `S`를 적습니다.
4. `plan-usage.json`의 `lastSent`·`lastSentAt`(`L`)과 서버 화면의 값(`V`)을 적습니다.
5. 3분 동안 한가하게 두고 `run` 줄이 늘어나는지, `rl`이 바뀌는지 봅니다.

**판정**
| 관찰 | 뜻 |
|---|---|
| `S`가 `U`와 다르고, 다음 응답이 와야 `S`가 따라옴 | Claude Code가 응답 때만 값을 갱신합니다. kit 쪽 문제가 아닙니다 |
| `S`는 `U`와 같은데 `L`이 다름 | 전송이 안 됐습니다. 그 사이 `decision`·`send` 줄을 봅니다: `interval`이면 1분 간격 때문(최대 1분 지연), `send`의 `status`가 0이거나 2xx가 아니면 전송 실패(1분 뒤 재시도) |
| `L`은 같은데 `V`가 다름 | 서버 쪽입니다. 서버 로그와 수신 시각을 확인합니다 |
| `V`가 `U`와 같음 | 지연 없음. 사용률이 소수라 반올림 차이일 수 있습니다 |

임시 조치: 값이 오래 비어 있으면 `plan-usage.json`을 지우세요. 다음 작업 때 다시 보냅니다.

### 설치 시 동작

| 프로젝트 `.claude/settings.json`의 statusLine | 설치기 |
|---|---|
| 없음 | kit 명령을 넣습니다. 기본 출력은 `5h 42% · 7d 13%` 한 줄입니다 |
| 이미 kit 명령 | 그대로 둡니다(명령 문자열만 최신 형식으로) |
| 다른 명령 | 감싸기: 확인을 받은 뒤 원래 값을 `.claude/team/observe/statusline.json`에 보존하고 kit 명령으로 바꿉니다. kit 스크립트가 원래 명령을 같은 입력으로 실행해 그 출력을 그대로 보여 줍니다(2초 제한, 넘거나 실패하면 기본 한 줄) |
| `type`이 command가 아님 | 건드리지 않습니다 |

- 다른 명령이 있을 때 `--statusline` 없이 실행하면 터미널에서는 `[y/N]`으로 묻고, 터미널이 아니면(CI, Claude Code 안에서 실행 등) 건너뜁니다. `--statusline=wrap`이면 묻지 않고 감싸고, `--statusline=skip`이면 statusLine을 건드리지 않습니다.
- **사용자 설정**(`~/.claude/settings.json`)의 statusLine은 고치지 않습니다. 프로젝트 설정이 우선이라 이 프로젝트에서는 사용자 설정의 상태 줄이 가려지는데, kit 스크립트가 실행할 때마다 그 명령을 읽어 감싸므로 원래 출력이 그대로 보입니다.
- **`.claude/settings.local.json`**에 statusLine이 있으면 그것이 우선이라 kit 스크립트가 실행되지 않습니다. 설치기는 알림만 하고 이 파일을 고치지 않습니다.
- `statusline.json`은 커밋하세요. 같은 저장소를 쓰는 다른 PC와 클라우드 세션에서도 원래 상태 줄이 보이게 됩니다.
- 설치기는 `refreshInterval`을 넣지 않습니다. 한가할 때 다시 실행해도 멈춤으로 처리되어 하는 일이 없기 때문입니다. 원래 statusLine에 사용자가 둔 `refreshInterval`이 있으면 감쌀 때 그대로 옮깁니다.

### 되돌리기

```bash
npx --yes github:winterairy/dev-team-kit restore-statusline
```

보존한 원래 statusLine으로 되돌리고 `statusline.json`을 지웁니다. 원래 statusLine이 없었다면 kit statusLine을 지웁니다. 손으로 하려면 settings.json의 `statusLine`을 `statusline.json`의 `wrap` 값으로 바꾸고 그 파일을 지우면 됩니다.

### 로컬 관찰 서버로 보낼 때

셸에 `HTTPS_PROXY`·`HTTP_PROXY`가 설정된 PC에서 `http://127.0.0.1`의 로컬 서버로 보내려면 `NO_PROXY=127.0.0.1,localhost`도 설정하세요. 전송에 쓰는 curl이 프록시 환경 변수를 따릅니다.

### Windows
Claude Code는 Windows에서 Git Bash가 있으면 Git Bash로, 없으면 PowerShell로 statusLine 명령을 실행합니다. kit 명령 `node "${CLAUDE_PROJECT_DIR:-.}/…"`은 bash 문법이라 **Git Bash가 있어야 동작합니다.** PowerShell만 있는 PC에서는 상태 줄이 비어 보일 수 있으니 `--statusline=skip`으로 설치하세요.

## 권장 스킬 (선택)

없으면 각 BOT이 기본 규칙으로 작업합니다. 클라우드 세션에서 쓰려면 프로젝트의 `.claude/skills/`에 커밋되어 있거나 claude.ai에서 켜 둔 스킬이어야 합니다.

| 스킬 | 쓰는 BOT | 용도 |
|---|---|---|
| Web Design Guidelines (`vercel-labs/agent-skills`) | 디자인(리뷰) | UI 코드의 접근성·UX 점검 |
| Playwright CLI (`microsoft/playwright-cli`) | 디자인(리뷰), QA | 브라우저 조작, 스크린샷 |
| Taste Skill (`Leonxlnx/taste-skill`) | 개발(마케팅 페이지) | 랜딩 페이지 구성 |
| Awesome DESIGN.md (`VoltAgent/awesome-design-md`) | 디자인(초안) | 레퍼런스. 설치 불필요 |

## 구조

```
bin/cli.mjs                 설치 명령
kit/                        프로젝트의 .claude/ 아래로 복사되는 파일
  agents/                   역할 BOT 8개
  skills/caveman/           책임자 말투 스킬 (Apache-2.0, 원본 그대로)
  commands/task.md          /task
  commands/team-init.md     /team-init
  settings.json             병합할 hook과 거부 규칙
  team/process.md           책임자 BOT 진행 규칙
  team/profile.template.md  프로젝트 설정 형식
  team/checklists/          플랫폼별 보안·배포 점검표
  team/templates/           상태 파일, DESIGN.md 템플릿
  team/guard/guard.mjs      강제 push·기본 브랜치 push·병합·배포를 막는 hook
  team/observe/observe.mjs  관찰 서버로 이벤트를 보내는 hook
  team/observe/statusline.mjs  플랜 사용량을 보내는 statusLine
test/                       node --test
```

## 개발

```bash
npm test
```

## 알려진 제한

- 여러 저장소를 붙인 클라우드 세션과 Projects의 클라우드 스레드에서는 저장소의 hook이 실행되지 않아 관찰 이벤트가 오지 않습니다.
- `claude -p`처럼 바로 끝나는 실행에서는 마지막 Stop 이벤트가 전송되지 않을 수 있습니다. SessionEnd는 전송됩니다.
- statusLine은 클라우드 세션에서 실행되는지 아직 확인하지 않았습니다.
- 서브에이전트의 토큰은 부모의 Agent 도구 호출이 끝날 때와 SubagentStop 때 집계합니다. 백그라운드로 띄운 서브에이전트는 SubagentStop 시점 값만 들어옵니다.
