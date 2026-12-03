# podstudy 文字起こし速度テスト用イメージ
# NAS（Synology DS224+ / Celeron J4125）は AVX 命令を持たないため、
# 公式イメージ（AVX2 前提）は使えない。AVX なし・SSE4.2 までで自前ビルドする。
FROM debian:bookworm-slim AS build
ARG WHISPER_VERSION=v1.9.6
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates cmake make g++ && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch ${WHISPER_VERSION} https://github.com/ggml-org/whisper.cpp /src
WORKDIR /src
RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
      -DGGML_NATIVE=OFF -DGGML_SSE42=ON \
      -DGGML_AVX=OFF -DGGML_AVX2=OFF -DGGML_AVX512=OFF -DGGML_FMA=OFF -DGGML_F16C=OFF -DGGML_BMI2=OFF \
      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
 && cmake --build build -j"$(nproc)" --target whisper-cli

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg curl ca-certificates python3 time && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/build/bin/whisper-cli /usr/local/bin/whisper-cli
COPY run.sh /run.sh
ENTRYPOINT ["sh", "/run.sh"]
