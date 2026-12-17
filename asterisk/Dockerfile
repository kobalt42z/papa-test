# Asterisk built from the official source release, pinned by version and checksum.
# Build: docker compose build asterisk  (about 5 to 10 minutes on a small server)

ARG BASE=ubuntu:24.04@sha256:b70dd3c4c01054b2d52f59986b17a9b070612a0a8eee1bc8a8dde885bd120e18

FROM ${BASE} AS build
ARG ASTERISK_VERSION=22.12.0
ARG ASTERISK_SHA256=f8b2ba98aac6c4ff3376bc0a2868bea6ed577ca684efb7ec739ae6e8ce6e35e2
ARG PJPROJECT_VERSION=2.17
ARG PJPROJECT_SHA256=04b2eb1f0f01aa0ad1945b167171843448a51aa6b7c3e806496d434f13a112b7
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential pkg-config bzip2 patch file curl ca-certificates \
      libedit-dev libjansson-dev libxml2-dev uuid-dev libsqlite3-dev \
      libssl-dev libsrtp2-dev \
    && rm -rf /var/lib/apt/lists/*
# Both downloads are checked against the pinned sha256 before use.
ADD --checksum=sha256:${ASTERISK_SHA256} \
    https://github.com/asterisk/asterisk/releases/download/${ASTERISK_VERSION}/asterisk-${ASTERISK_VERSION}.tar.gz /usr/src/asterisk.tar.gz
# Asterisk's build looks for the bundled PJSIP tarball in /tmp before downloading it.
ADD --checksum=sha256:${PJPROJECT_SHA256} \
    https://raw.githubusercontent.com/asterisk/third-party/master/pjproject/${PJPROJECT_VERSION}/pjproject-${PJPROJECT_VERSION}.tar.bz2 /tmp/pjproject-${PJPROJECT_VERSION}.tar.bz2
WORKDIR /usr/src
RUN tar xzf asterisk.tar.gz && mv asterisk-${ASTERISK_VERSION} asterisk
WORKDIR /usr/src/asterisk
RUN ./configure --with-pjproject-bundled --with-jansson-bundled=no --without-x11 --without-gtk2 > /dev/null \
 && make menuselect.makeopts \
 && menuselect/menuselect --disable BUILD_NATIVE \
      --disable-category MENUSELECT_CORE_SOUNDS --disable-category MENUSELECT_MOH \
      --disable-category MENUSELECT_EXTRA_SOUNDS menuselect.makeopts \
 && for m in chan_iax2 chan_unistim chan_mgcp chan_skinny chan_sip res_stir_shaken res_phoneprov res_pjsip_phoneprov_provider; do \
      menuselect/menuselect --disable "$m" menuselect.makeopts >/dev/null 2>&1 || true; done \
 && make -j"$(nproc)" > /dev/null \
 && make install DESTDIR=/staging > /dev/null
RUN strip --strip-unneeded /staging/usr/sbin/asterisk /staging/usr/lib/asterisk/modules/*.so /staging/usr/lib/libasterisk*.so* 2>/dev/null; rm -rf /staging/var/run; true

FROM ${BASE}
ARG ASTERISK_VERSION=22.12.0
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      libedit2 libjansson4 libxml2 libuuid1 libsqlite3-0 libssl3t64 libsrtp2-1 \
      ca-certificates tzdata iproute2 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -r asterisk && useradd -r -g asterisk -d /var/lib/asterisk -s /usr/sbin/nologin asterisk
COPY --from=build /staging/ /
RUN ldconfig && mkdir -p /etc/asterisk /var/log/asterisk /var/spool/asterisk /var/run/asterisk /var/lib/asterisk/moh \
 && chown -R asterisk:asterisk /etc/asterisk /var/log/asterisk /var/spool/asterisk /var/run/asterisk /var/lib/asterisk
COPY conf/ /usr/share/webphone/conf/
COPY entrypoint.sh gen-config.sh healthcheck.sh /usr/local/bin/
RUN chmod 755 /usr/local/bin/entrypoint.sh /usr/local/bin/gen-config.sh /usr/local/bin/healthcheck.sh
LABEL org.opencontainers.image.title="webphone-asterisk" org.opencontainers.image.version="${ASTERISK_VERSION}"
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s CMD /usr/local/bin/healthcheck.sh
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
