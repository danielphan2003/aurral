FROM node:26.13.0-trixie-slim@sha256:e4db4c914bf8ad241bd24804fc25d272d89bad97e68cdc8a1414862790a02c39 AS node-base

FROM ghcr.io/voidzero-dev/vite-plus:1.7.0@sha256:dcdbe5282b3c2087fec3f5e38272b8e04939f1ef5c565b8bfec0cbfb66f238ae AS vite-plus

FROM mwader/static-ffmpeg:9.0.2-1@sha256:f5d100184884eb3e82b0eb14bb5ebf98da99826ac824989720297fb9ef21c822 AS ffmpeg

FROM cloudflare/cloudflared:2026.11.1@sha256:e613aadbc2d9511785d2e67a86b0c8ac18dd63a3f9af0d06faf04cbfdcb35f2d AS cloudflared

FROM vite-plus AS builder

WORKDIR /app

COPY --chown=vp:vp package.json pnpm-lock.yaml pnpm-workspace.yaml .nvmrc ./
COPY --chown=vp:vp backend/package.json ./backend/
COPY --chown=vp:vp frontend/package.json ./frontend/
COPY --chown=vp:vp docs/package.json ./docs/
RUN --mount=type=cache,target=/home/vp/.local/share/pnpm/store,uid=1000,gid=1000 \
    vp install --frozen-lockfile --filter aurral-frontend

COPY --chown=vp:vp frontend/ ./frontend/
COPY --chown=vp:vp lib/ ./lib/
ARG APP_VERSION=unknown
ARG GITHUB_REPO=lklynet/aurral
ARG RELEASE_CHANNEL=stable
ENV VITE_APP_VERSION=$APP_VERSION
ENV VITE_GITHUB_REPO=$GITHUB_REPO
ENV VITE_RELEASE_CHANNEL=$RELEASE_CHANNEL
RUN pnpm --filter aurral-frontend run build

FROM vite-plus AS backend-deps

WORKDIR /app

COPY --chown=vp:vp package.json pnpm-lock.yaml pnpm-workspace.yaml .nvmrc ./
COPY --chown=vp:vp backend/package.json ./backend/
COPY --chown=vp:vp frontend/package.json ./frontend/
COPY --chown=vp:vp docs/package.json ./docs/
RUN --mount=type=cache,target=/home/vp/.local/share/pnpm/store,uid=1000,gid=1000 \
    vp install --frozen-lockfile --prod --filter aurral --filter aurral-backend && \
    cd backend && \
    node -e "require('sharp')"

FROM node-base AS runtime

WORKDIR /app

RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    fontconfig \
    fonts-dejavu-core \
    fonts-noto-color-emoji \
    python3 \
    python3-venv \
    flac \
    libchromaprint-tools \
    rsgain \
    ca-certificates \
    libjemalloc2 \
    tini \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1001 nodejs \
    && useradd --uid 1001 --gid nodejs --shell /usr/sbin/nologin --create-home nodejs \
    && mkdir -p /config \
    && chown -R nodejs:nodejs /config

ENV LD_PRELOAD=libjemalloc.so.2 \
    MALLOC_CONF=background_thread:true,dirty_decay_ms:1000,muzzy_decay_ms:1000

ADD --checksum=sha256:8ef978afa6138b266fd53d3d848f0438f7e10c78766e45f82d679e00504cdab7 \
    https://github.com/FraysKosher/flac-verifier/archive/55dd14ab08988c34f6f163cf5bb0c6119ec7df73.tar.gz /tmp/fv.tar.gz
RUN python3 -m venv /opt/audio-tools/venv \
    && /opt/audio-tools/venv/bin/pip install --no-cache-dir \
        numpy==2.2.6 scipy==1.15.3 soundfile==0.13.1 mutagen==1.47.0 pillow==12.3.0 \
        pykakasi==2.3.0 pypinyin==0.55.0 korean-romanizer==0.28.0 \
        opencc-python-reimplemented==0.1.7 fugashi==1.5.2 unidic-lite==1.0.8 jaconv==0.5.0 \
    && /opt/audio-tools/venv/bin/pip install --no-cache-dir --no-deps cutlet==0.5.2 \
    && SITE_DIR=$(/opt/audio-tools/venv/bin/python -c 'import sysconfig; print(sysconfig.get_path("purelib"))') \
    && printf '%s\n' \
        'import jaconv' \
        'def zen_to_han(text, kana=True, digit=True, ascii=True):' \
        '    return jaconv.z2h(text, kana=kana, digit=digit, ascii=ascii)' \
        'def han_to_zen(text, kana=True, digit=True, ascii=True):' \
        '    return jaconv.h2z(text, kana=kana, digit=digit, ascii=ascii)' \
        > "${SITE_DIR}/mojimoji.py" \
    && /opt/audio-tools/venv/bin/python -c 'import cutlet; assert cutlet.Cutlet().romaji("東京").lower() == "tokyo"' \
    && mkdir /opt/flac-verifier \
    && tar -xzf /tmp/fv.tar.gz -C /opt/flac-verifier --strip-components=1 \
        flac-verifier-55dd14ab08988c34f6f163cf5bb0c6119ec7df73/LICENSE \
        flac-verifier-55dd14ab08988c34f6f163cf5bb0c6119ec7df73/motor_flac.py \
        flac-verifier-55dd14ab08988c34f6f163cf5bb0c6119ec7df73/_motor_bits.py \
        flac-verifier-55dd14ab08988c34f6f163cf5bb0c6119ec7df73/_motor_cache.py \
        flac-verifier-55dd14ab08988c34f6f163cf5bb0c6119ec7df73/_motor_espectral.py \
        flac-verifier-55dd14ab08988c34f6f163cf5bb0c6119ec7df73/_motor_veredicto.py \
    && rm /tmp/fv.tar.gz \
    && chmod -R a+rX /opt/audio-tools /opt/flac-verifier
ENV FLAC_VERIFIER_CACHE_DIR=/tmp/fv-cache HOME=/tmp

COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/
COPY --from=cloudflared /usr/local/bin/cloudflared /usr/local/bin/

ADD --chmod=755 --checksum=sha256:e51e69e89489f199530f13d32a4342da3ddb2cf34842f364603a066db05afbf3 \
    https://github.com/yt-dlp/yt-dlp/releases/download/2026.10.26/yt-dlp \
    /usr/local/bin/yt-dlp
RUN yt-dlp --version && ffmpeg -version && ffprobe -version && cloudflared --version \
    && flac --version && fpcalc -version && rsgain --version

COPY package.json ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
COPY --from=backend-deps /app/node_modules ./node_modules
COPY --from=backend-deps /app/backend/node_modules ./backend/node_modules

COPY backend/ ./backend/
COPY lib/ ./lib/
COPY --from=builder /app/frontend/dist ./frontend/dist
COPY --chmod=755 backend/docker-entrypoint.sh /usr/local/bin/

ARG APP_VERSION=unknown
ENV APP_VERSION=$APP_VERSION
ARG GITHUB_REPO=lklynet/aurral
ENV GITHUB_REPO=$GITHUB_REPO

EXPOSE 3001

ENTRYPOINT ["tini", "-s", "--", "docker-entrypoint.sh"]
CMD ["node", "--max-semi-space-size=4", "backend/server.ts"]
