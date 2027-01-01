FROM denoland/deno:2.9.9
WORKDIR /app
COPY deno.json deno.lock ./
COPY src ./src
RUN deno cache --frozen src/main.ts src/worker.ts
USER deno
CMD ["deno", "task", "start"]
