FROM python:3.11-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg rubberband-cli libsndfile1 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# Uncomment for Demucs stems (adds ~1GB; CPU is slow, GPU recommended):
# RUN pip install --no-cache-dir demucs==4.0.1
COPY *.py .
ENV PORT=8080
CMD ["sh", "-c", "uvicorn app:app --host 0.0.0.0 --port ${PORT}"]
