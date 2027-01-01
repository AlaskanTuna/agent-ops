# A machine with no Bun and no DuckDB. Ubuntu 22.04 has the oldest glibc the download supports.
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
RUN useradd -m user
USER user
