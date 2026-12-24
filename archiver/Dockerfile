FROM python:3.12-slim

ARG TARGETARCH
ENV DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg curl unzip ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# TwitchDownloaderCLI (same chat downloader Ganymede uses)
RUN case "${TARGETARCH:-amd64}" in \
      amd64) asset="Linux-x64" ;; \
      arm64) asset="LinuxArm64" ;; \
      *) echo "Unsupported arch ${TARGETARCH}" && exit 1 ;; \
    esac \
 && url=$(curl -fsSL https://api.github.com/repos/lay295/TwitchDownloader/releases/latest \
      | python3 -c "import json,sys; print(next(a['browser_download_url'] for a in json.load(sys.stdin)['assets'] if a['name'].startswith('TwitchDownloaderCLI') and a['name'].endswith('-$asset.zip')))") \
 && curl -fsSL "$url" -o /tmp/td.zip \
 && unzip /tmp/td.zip -d /usr/local/bin \
 && chmod +x /usr/local/bin/TwitchDownloaderCLI \
 && rm /tmp/td.zip

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY archiver ./archiver

VOLUME /data
CMD ["python", "-m", "archiver.main"]
