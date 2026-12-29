FROM python:3.12-slim-trixie@sha256:a6e34c598f2467ed0e9a8d349809fcd8b5c603269512df273a0bb1784edc11b1
RUN apt-get update && apt-get install -y --no-install-recommends libchromaprint-tools ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY identify.py queue/worker.py queue/fingerprinter.py queue/genres.py queue/schema.sql ./
USER 10001:10001
ENTRYPOINT ["python3","-B","-u"]
