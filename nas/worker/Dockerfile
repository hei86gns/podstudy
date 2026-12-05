# podstudy NAS 文字起こし係
# NAS（Synology DS224+ / Celeron J4125）は AVX 命令を持たないので、AVX なしで whisper.cpp を組み立てる。
# Mac で作る：docker build --platform linux/amd64 -t podstudy-nas:1 . && docker save podstudy-nas:1 -o podstudy-nas.tar
FROM debian:bookworm-slim AS build
ARG WHISPER_VERSION=v1.9.6
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates cmake make g++ curl && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch ${WHISPER_VERSION} https://github.com/ggml-org/whisper.cpp /src
WORKDIR /src
RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
      -DGGML_NATIVE=OFF -DGGML_SSE42=ON \
      -DGGML_AVX=OFF -DGGML_AVX2=OFF -DGGML_AVX512=OFF -DGGML_FMA=OFF -DGGML_F16C=OFF -DGGML_BMI2=OFF \
      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
 && cmake --build build -j"$(nproc)" --target whisper-cli
RUN mkdir /models && curl -fsSL -o /models/ggml-base.en.bin \
      https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg ca-certificates python3 && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/build/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=build /models /models
COPY worker.py /app/worker.py
ENV PYTHONUNBUFFERED=1 TZ=JST-9
ENTRYPOINT ["python3", "/app/worker.py"]
