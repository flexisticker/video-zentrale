# Video-Zentrale – läuft als Container auf Unraid

# Spracherkennung whisper.cpp (nur das Programm; das Modell lädt die Zentrale beim ersten Bedarf nach /data/whisper)
FROM node:22-slim AS whisper
RUN apt-get update && apt-get install -y --no-install-recommends git cmake build-essential ca-certificates && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch v1.9.5 https://github.com/ggml-org/whisper.cpp /src \
 && cmake -S /src -B /src/build -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON \
      -DGGML_OPENMP=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DCMAKE_BUILD_TYPE=Release \
 && cmake --build /src/build -j"$(nproc)" --target whisper-cli

# Dieselbe Spracherkennung mit NVIDIA-CUDA (GTX 1050 Ti = Architektur 61; 75/86 für neuere Karten).
# Die Zentrale probiert diese Variante zuerst und nimmt sonst die normale (Prozessor).
FROM nvidia/cuda:12.4.1-devel-ubuntu22.04 AS whisper-cuda
RUN apt-get update && apt-get install -y --no-install-recommends git cmake build-essential ca-certificates && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch v1.9.5 https://github.com/ggml-org/whisper.cpp /src \
 && cmake -S /src -B /src/build -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES="61;75;86" -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF \
      -DGGML_OPENMP=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DCMAKE_BUILD_TYPE=Release \
 && cmake --build /src/build -j"$(nproc)" --target whisper-cli \
 && mkdir /cudalibs \
 && ldd /src/build/bin/whisper-cli | awk '/=> \/usr\/local\/cuda/ {print $3}' | xargs -r -I{} cp -L {} /cudalibs/ \
 && ls -la /cudalibs

FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
# yt-dlp (eigenständige Datei, ohne Python): Twitch-VODs nach dem Stream in den Eingang laden (optional, Einstellungen → Twitch)
# Feste Version + Prüfsumme (aus SHA2-256SUMS des Releases). Neue Version: beide Werte zusammen ändern.
ARG YTDLP_VERSION=2026.11.23
ARG YTDLP_SHA256=249ddb058234276bc449b9cd9492aad9f133bda5923c61a9e39983ae114ef17d
ADD --chmod=755 https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/yt-dlp_linux /usr/local/bin/yt-dlp
RUN echo "${YTDLP_SHA256}  /usr/local/bin/yt-dlp" | sha256sum -c -
COPY --from=whisper /src/build/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=whisper-cuda /src/build/bin/whisper-cli /usr/local/bin/whisper-cli-cuda
COPY --from=whisper-cuda /cudalibs /usr/local/lib/whisper-cuda
WORKDIR /app
ENV NODE_ENV=production PORT=8090 DATA_DIR=/data VIDEO_DIR=/videos TZ=Europe/Berlin
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server ./server
COPY public ./public
COPY fonts ./fonts
COPY assets ./assets
COPY tools/rechenhelfer ./tools/rechenhelfer
# Versionierung: setzt die GitHub Action (Build-Nummer, Commit, Datum)
ARG BUILD_NUMBER=""
ARG GIT_COMMIT=""
ARG BUILD_DATE=""
ENV BUILD_NUMBER=$BUILD_NUMBER GIT_COMMIT=$GIT_COMMIT BUILD_DATE=$BUILD_DATE
# Unraid: Eintrag „WebUI“ im Container-Menü
LABEL net.unraid.docker.webui="http://[IP]:[PORT:8090]/"
LABEL net.unraid.docker.icon="https://raw.githubusercontent.com/flexisticker/video-zentrale/main/public/icons/icon-512.png"
EXPOSE 8090
VOLUME ["/data", "/videos"]
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:8090/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]
