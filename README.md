# ThreadSync (SIA 101 lab)

1. Cloud DB: run `database/cloud.sql` in the Neon SQL Editor.
2. Local DB: `docker compose up -d`, then `docker exec -i local-pos-db psql -U admin -d threadsync_local < database/local.sql`
3. In each of cloud-api, local-api, online-store, local-pos: copy `.env.example` to `.env`, fill it in, `npm install`.
4. `npm start` for the APIs, `npm run dev` for the two frontends (store :5173, POS :5174).

Deploy cloud-api on Render and online-store on Vercel (set each one's Root Directory to its folder).
