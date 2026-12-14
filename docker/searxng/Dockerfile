# The base is the upstream image. A local build can start from a released
# Compendiq image instead, because every step below can be repeated:
#   docker build --build-arg SEARXNG_BASE_IMAGE=ghcr.io/compendiq/compendiq-ce-searxng:<version> .
ARG SEARXNG_BASE_IMAGE=searxng/searxng:latest
FROM ${SEARXNG_BASE_IMAGE}

# A released Compendiq image already ends with USER searxng.
USER root

# Image-owned files live outside the upstream /etc/searxng and /var/cache/searxng
# volumes: an existing volume shadows anything the image puts in them, so
# changes there would never reach upgraded installations.
COPY settings.yml.template limiter.toml tracker-patterns-baseline.json tracker-patterns-baseline.LICENSE /usr/local/share/compendiq/
COPY searxng-supervisor.py render-limiter.py /usr/local/bin/
COPY patch-tracker-patterns.py patch-botdetection.py /tmp/
RUN python3 /tmp/patch-tracker-patterns.py /usr/local/searxng/searx/data/tracker_patterns.py && \
    python3 /tmp/patch-botdetection.py /usr/local/searxng/searx/botdetection/trusted_proxies.py && \
    rm /tmp/patch-tracker-patterns.py /tmp/patch-botdetection.py && \
    chown searxng:searxng /usr/local/share/compendiq/settings.yml.template \
      /usr/local/share/compendiq/limiter.toml \
      /usr/local/share/compendiq/tracker-patterns-baseline.json \
      /usr/local/share/compendiq/tracker-patterns-baseline.LICENSE && \
    chmod +x /usr/local/bin/searxng-supervisor.py /usr/local/bin/render-limiter.py && \
    rm -f /usr/local/bin/generate-settings.sh /etc/searxng/settings.yml.template

# Mount point of the volume the backend shares with this container (read-only
# here) to publish the instance contact URL. Docker copies owner and mode from
# the image into a new named volume, but only a non-empty directory, and the
# backend (uid 1000) must be able to write there.
RUN mkdir -p /app/searxng-config && \
    touch /app/searxng-config/.keep && \
    chown -R 1000:1000 /app/searxng-config && \
    chmod 755 /app/searxng-config

USER searxng

ENTRYPOINT ["/usr/local/bin/searxng-supervisor.py"]
