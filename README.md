<p align="center">
  <img src="docs/cover.png" alt="PDF Chat: ask your documents and see the proof" width="100%">
</p>

# PDF Chat

**Upload PDFs, ask questions in plain language, and get answers that quote the exact passage.** Click a source and the PDF opens right in the app, on the right page, with the quote highlighted.

**Live demo:** <https://consultation-chatbot-seven.vercel.app> (a public demo, limited to 15 questions per day per visitor. Please don't upload sensitive files.)

No sample file handy? Try the PDFs in [`sample-pdf/`](sample-pdf/): a service agreement, a project plan and an employee handbook. Upload two of them together and ask something that spans both.

---

## What it does

- **Answers with proof.** Every factual answer includes a short quote and the page number. The server checks that each quote really appears in the document, and drops any that don't.
- **Built-in PDF viewer.** Click *View page N* on a source to open the page next to the chat, scrolled to the highlighted quote.
- **Several PDFs per chat.** Ask across multiple files at once. Each source names the file it came from.
- **Streaming answers.** Text appears as it is written, with Stop and Retry.
- **Chat history.** Chats are saved, searchable by preview, and can be renamed or deleted from the sidebar.
- **No sign-up.** Each browser gets a private anonymous account. Nobody can see anyone else's chats or files.
- **Safe by default.** Private file storage, row-level security, rate limits, and a daily question cap.

---

## How it works

```
Upload PDF -> split into pages and chunks -> embed (OpenAI) -> store in Supabase (pgvector)
Ask a question -> search the chunks (vector + keyword) -> model writes an answer with quotes
-> server verifies every quote against the chunk -> answer + sources streamed to the browser
```

---

## Tech stack

| Layer    | Technology                                           |
| -------- | ---------------------------------------------------- |
| Frontend | Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4, PDF.js |
| Backend  | FastAPI (Python 3.12)                                |
| Database | Supabase: Postgres + pgvector, Auth, private Storage |
| AI       | OpenAI `gpt-4o-mini` (chat), `text-embedding-3-small` (search) |
| Hosting  | Vercel (frontend and backend), Render-ready Dockerfile for the backend |

---

## Set it up yourself

You need Node.js 20+, Python 3.10+, a free [Supabase](https://supabase.com) project and an [OpenAI API key](https://platform.openai.com/api-keys).

### 1. Supabase

1. Open your project's **SQL Editor** and run every file in [`supabase/migrations/`](supabase/migrations) **in filename order** (or run `supabase db push` with the Supabase CLI).
2. Go to **Authentication → Sign In / Providers** and turn on **Allow anonymous sign-ins**.
3. Copy your project URL, the `anon`/publishable key, and the `service_role` key from **Project Settings → API**. The service key is a secret: it only goes in the backend.

### 2. Backend

```bash
cd service
python -m venv venv
source venv/bin/activate          # Windows: venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env              # then fill in the three required values
uvicorn main:app --reload         # http://localhost:8000
```

### 3. Frontend

```bash
cd frontend/chatbot
npm install
cp .env.example .env.local        # then fill in the values
npm run dev                       # http://localhost:3000
```

Open <http://localhost:3000>, upload a PDF from `sample-pdf/`, and ask a question.

### 4. Deploy

- **Frontend:** import the repo into Vercel with root directory `frontend/chatbot`, and add the three `NEXT_PUBLIC_*` variables below.
- **Backend:** Vercel works for small PDFs. For larger files use Render (or any Docker host): create a Web Service from the repo with root directory `service`, runtime Docker, health check `/health`, and set `FRONTEND_ORIGIN` to your frontend URL and `TRUST_PROXY_HEADERS=true`. Rate limits are kept in memory, so run a single instance.
- **Protect your wallet:** set a hard monthly spend limit on your OpenAI key, and lower `DAILY_CHAT_LIMIT` if you share the app publicly.

---

## Environment variables

### Backend (`service/.env`)

| Variable               | Description                              |
| ---------------------- | ---------------------------------------- |
| `SUPABASE_URL`         | Required. Your Supabase project URL      |
| `SUPABASE_SERVICE_KEY` | Required. Supabase `service_role` key (keep secret) |
| `OPENAI_API_KEY`       | Required. Your OpenAI API key            |
| `FRONTEND_ORIGIN`      | Your deployed frontend URL(s), comma-separated, exact origins only. `localhost:3000` is always allowed |
| `DAILY_CHAT_LIMIT`     | Optional. Questions per user per day, default `15` (the demo banner text in `app/page.tsx` is hardcoded, update it too) |
| `MAX_UPLOAD_MB`        | Optional. Max PDF size, default `10`     |
| `MAX_PDF_PAGES`        | Optional. Max PDF pages, default `100`   |
| `TRUST_PROXY_HEADERS`  | Optional. Set `true` behind a proxy that sets `X-Forwarded-For`, so rate limits use the real client IP |
| `CHAT_MODEL`           | Optional. OpenAI chat model, default `gpt-4o-mini` |
| `EMBEDDING_MODEL`      | Optional. Must produce 1536 dimensions, default `text-embedding-3-small` |
| `SEARCH_MATCH_COUNT`   | Optional. Chunks retrieved per search, default `8` (max 30) |
| `HISTORY_TOKEN_LIMIT`  | Optional. Older chat turns are summarised above this many tokens, default `6000` |

### Frontend (`frontend/chatbot/.env.local`)

| Variable                        | Description                                   |
| ------------------------------- | --------------------------------------------- |
| `NEXT_PUBLIC_API_URL`           | URL of the backend, e.g. `http://localhost:8000` |
| `NEXT_PUBLIC_SUPABASE_URL`      | Your Supabase project URL                     |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon/publishable key (safe for browsers, tables are locked by RLS) |
| `NEXT_PUBLIC_MAX_UPLOAD_MB`     | Optional. Upload size check, default `10`     |

---

## Project structure

```
consultation-chatbot/
├── frontend/chatbot/        Next.js app
│   ├── app/                 page.tsx (chat), components/ (Sidebar, ChatWindow, CitationCard, PdfViewer, FileUploader)
│   └── lib/                 api.ts (authenticated fetch), supabase.ts (anonymous auth), sse.ts, highlight.ts
├── service/                 FastAPI backend
│   ├── main.py              routes, auth, rate limits
│   ├── agent.py             search + answer loop, citation checks
│   ├── ingestion.py, retrieval.py, history.py, security.py, config.py
│   └── tests/               pytest suite (fake Supabase and OpenAI, no network needed)
├── supabase/migrations/     database setup, run in filename order
├── sample-pdf/              PDFs to try the app with
└── .github/workflows/       CI: backend tests, frontend type-check, lint, tests, build
```

---

## API

All routes except `/health` need `Authorization: Bearer <Supabase access token>`.

| Method   | Endpoint                   | Description                              |
| -------- | -------------------------- | ---------------------------------------- |
| `GET`    | `/health`                  | Liveness check                           |
| `POST`   | `/conversation/init`       | Create a chat                            |
| `POST`   | `/uploadfile?session_id=`  | Upload a PDF                             |
| `POST`   | `/process_file?file_id=`   | Start indexing (runs in the background)  |
| `GET`    | `/documents/{id}`          | Indexing status of a file                |
| `GET`    | `/documents/{id}/url`      | Short-lived signed URL for the PDF       |
| `POST`   | `/conversation/stream`     | Stream an answer (Server-Sent Events)    |
| `POST`   | `/conversation`            | Same, without streaming                  |
| `GET`    | `/sessions?limit=&offset=` | List your chats                          |
| `PATCH`  | `/sessions/{id}`           | Rename a chat                            |
| `DELETE` | `/sessions/{id}`           | Delete a chat and its files              |
| `GET`    | `/sessions/{id}/messages`  | Messages in a chat                       |
| `GET`    | `/sessions/{id}/files`     | Files in a chat                          |

---

## Tests

```bash
cd service && pip install -r requirements.txt -r requirements-dev.txt && python -m pytest
cd frontend/chatbot && npm test && npx tsc --noEmit && npm run lint
```

---

## Troubleshooting

| Problem | Fix |
| ------- | --- |
| "Couldn't load your chats" | Anonymous sign-ins are off. Enable them in Supabase under Authentication → Sign In / Providers. If CAPTCHA protection is on there, turn it off (the app has no CAPTCHA widget). |
| `Failed to fetch` on upload or chat | Add your frontend's exact origin to `FRONTEND_ORIGIN` in the backend env. Wildcards and preview URLs are not allowed. |
| Answers have no sources | Make sure the file finished indexing (status ready) and that you are on the latest backend. |
| The viewer shows "Couldn't load this file" | The signed link expired or the file was deleted. Close the viewer and try again. |
| "Demo limit reached" | The daily question cap. Raise `DAILY_CHAT_LIMIT` or wait a day. |

---

<details>
<summary><b>Database schema (simplified)</b></summary>

```sql
-- Stores chat sessions
session (
  id uuid PRIMARY KEY,
  created_at timestamptz,
  context_summary text
)

-- Groups documents per session
folder (
  id uuid PRIMARY KEY,
  folder_name json,
  session_id uuid REFERENCES session(id),
  created_at timestamptz
)

-- PDF file metadata
documents (
  id uuid PRIMARY KEY,
  folder_id uuid REFERENCES folder(id),
  doc_name text,
  file_path text,
  mime_type text
)

-- Text chunks with embeddings
chunks_and_embeddings (
  id uuid PRIMARY KEY,
  document_id uuid REFERENCES documents(id),
  chunk_content text,
  page_no int,
  embedding vector(1536)
)

-- Chat messages
messages (
  id uuid PRIMARY KEY,
  session_id uuid REFERENCES session(id),
  message_source text,   -- 'user' or 'ai'
  content text,
  created_at timestamptz
)
```

The migrations in `supabase/migrations/` are the source of truth. They add ownership (`session.user_id`), indexing status, document overviews, row-level security and the private storage bucket.

</details>

## License

MIT
