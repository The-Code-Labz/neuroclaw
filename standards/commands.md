## Commands

```bash
npm run dev        # Run CLI chat loop (tsx src/index.ts)
npm run dashboard  # Run dashboard server (tsx src/dashboard/server.ts)
npm run build      # Compile TypeScript to dist/
npm start          # Run compiled dist/index.js
```

There is no test suite. TypeScript type checking is the primary correctness gate: `npx tsc --noEmit`.
