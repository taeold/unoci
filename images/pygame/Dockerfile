FROM --platform=linux/arm64 python:3.13-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PYGAME_HIDE_SUPPORT_PROMPT=1 \
    UNPYGAME_FB=1

RUN apt-get update && apt-get install -y --no-install-recommends \
      libasound2 \
      libfreetype6 \
      libjpeg62-turbo \
      libpng16-16 \
      fontconfig \
      fonts-dejavu-core \
    && fc-cache -f \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir pygame-ce numpy pillow \
    && rm -rf /usr/local/lib/python3.13/site-packages/pygame/docs \
              /usr/local/lib/python3.13/site-packages/pygame/tests \
              /usr/local/lib/python3.13/site-packages/numpy/tests \
              /usr/share/doc /usr/share/man

COPY sitecustomize.py /usr/local/lib/python3.13/site-packages/sitecustomize.py

WORKDIR /app
CMD ["python3"]
