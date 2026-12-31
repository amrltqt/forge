FROM denoland/deno:2.9.9
WORKDIR /app
COPY deno.json deno.lock ./
COPY src ./src
COPY scripts ./scripts
COPY forge ./forge
RUN deno cache --frozen src/main.ts src/worker.ts src/postgres_worker.ts scripts/import-sqlite.ts scripts/forge.js
ENV RUNHOOK_HOST=0.0.0.0
EXPOSE 8787
CMD ["deno", "task", "start"]
