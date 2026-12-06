# LiveRoom

A free, self-hosted alternative to Slido for internal company use: **live polls, Q&A with upvotes, word clouds, ratings, ranking and timed quizzes with a leaderboard.** It has no npm dependencies. You only need Node.js 18 or newer, and your data stays on your own machine.

## Run it

**Automatic (recommended):** run this once. It creates the host password, opens the firewall port, makes LiveRoom start by itself every time you sign in (and restart if it crashes), then prints the links and the password. Use an *Administrator* PowerShell so the firewall step works.

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

Undo it with `powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Remove`.

**Manual:** double-click `start.cmd` (starts the server, opens the host page, restarts it if it crashes), or run `node server.js`.

The host password is saved in `data\host-password.txt`. Log in at `http://localhost:3000/host`.

| Setting | How | Default |
|---|---|---|
| Port | `PORT` env var | `3000` |
| Host password | `HOST_PASSWORD` env var | random, saved in `data/host-password.txt` |
| Data folder | `DATA_DIR` env var | `./data` |
| Bind address | `BIND` env var | `0.0.0.0` (all network interfaces) |
| Public address for QR code and join links | `PUBLIC_URL` env var, e.g. `https://live.company.com` | auto-detected LAN address |

## How people use it

1. **Host:** go to `/host`, log in, create an event. You get a 5-character code, for example `K7M2P`.
2. **Participants:** open `http://<server>:3000`, enter the code (or open `/j/K7M2P` directly). No account or app is needed.
3. **Presenter screen:** click *Open presenter screen* in the host console and put it on the projector. Keys: `1` activity, `2` Q&A, `3` leaderboard, `0` auto.
4. Add activities (poll, quiz, word cloud, rating, open text, ranking), then **Launch** them one at a time. Only one activity is live at once.

### Activity types
- **Multiple choice** (single or multi-select), **Word cloud** (3 words each), **Rating** (1-5), **Open text**, **Ranking**.
- **Quiz:** one correct answer, optional timer, up to 1000 points (faster correct answers score more), optional explanation shown after the question closes. Players must give a name. The correct answer and the distribution stay hidden until you end the question.
- **Q&A:** upvotes, anonymous option, optional moderation (approve or reject before questions appear), pin, mark answered.
- **Export CSV** gives activity results, per-person quiz answers and scores, the leaderboard and all Q&A.

### Import a quiz from a PDF
In the host console open **Activities > Import quiz / template** and drop a PDF (or paste text). LiveRoom reads the text, recognises the questions and shows a **review screen** where you fix anything before it is added. Nothing is saved until you press *Add*.

It understands:
- numbered questions (`1.`, `1)`, `Q1:`, `Question 1:`) with lettered options (`A.`, `a)`, `(B)`)
- the correct answer shown by `(correct)`, a tick, `*`, **green text**, an `Answer: B` line, or an answer key (`1. B`, `2-C`)
- `Explanation:` lines (shown to players after the question closes)
- a quiz printed twice (questions, then the same questions with answers marked): the copies are merged
- repeated page headers and footers (removed automatically)

Limits: scanned or image-only PDFs have no text and need OCR (not included, paste the text instead); password-protected PDFs must be unlocked first; PDFs are limited to 12 MB. Questions whose correct answer could not be found are flagged, never guessed.

### Importing quizzes
*Import quiz / template* offers the files in `templates/` and also accepts pasted JSON:

```json
[{ "type": "quiz", "title": "Question?", "options": ["A", "B", "C", "D"], "correctIdx": 2, "timeLimit": 30, "points": 1000, "explanation": "Optional" }]
```

`templates/sample-team-quiz.json` is a small example (polls plus quiz questions). Put your own `.json` files in `templates/` and they appear in the import dialog. Tip: spread the correct answer across A-D so participants cannot guess a pattern.

## Putting it on a company network

- Run it on any always-on PC or server. Allow the port in the Windows firewall, for example: `New-NetFirewallRule -DisplayName LiveRoom -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow`
- Give it a stable name or IP so the join link does not change.
- Keep it running with Task Scheduler ("At startup"), [NSSM](https://nssm.cc), or `pm2`.
- **Use HTTPS** if people join over Wi-Fi or a VPN you do not fully trust. Put it behind your existing reverse proxy (IIS, nginx, Caddy) and forward `X-Forwarded-Proto`; the host cookie then becomes `Secure`.
- Set `HOST_PASSWORD` yourself and share it only with hosts. Login attempts are rate-limited per IP.
- Back up the `data/` folder (`events.json`) if you need to keep results. Nothing is sent to any outside service.

## Limits and honest notes

- Designed for roughly a few hundred simultaneous participants per server. Updates are batched about 6 times per second. It is not a load-tested replacement for a commercial service for 5,000-person events.
- Data lives in one JSON file, so run a single server process.
- Participants are identified by a random ID in their browser, not by company login. A person who clears their browser data could answer twice. For auditable attendance, put the server behind your SSO proxy.
- A **QR code** for joining is shown on the presenter screen (key `4` for a full-screen join view) and in the host console. Press *Show on screen* on any question in the Q&A tab to display it large to the room.
- Not included yet: text-answer moderation, image polls, PowerPoint/Teams add-ins.
- The participant limits quoted in the Slido comparison do not apply here: only your server's capacity does.
