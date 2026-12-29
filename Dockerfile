FROM node:22-alpine
WORKDIR /app

# SEC-2026-11-06-002: Dieses Image ist SINGLE-STAGE - es gibt keine Builder-Stage,
# aus der .env wieder herausfaellt. Alle .env* sind deshalb in .dockerignore
# ausgeschlossen (Ausnahmen: *.example). Die einzigen Werte, die `vite build`
# frueher aus der lokalen .env gezogen hat, kommen als Build-Arg und werden nur
# fuer den Build-Layer gesetzt. Leer = same-origin. Cloud-Zugaenge (Supabase, R2)
# gehoeren NICHT dazu: der Browser fragt nur den eigenen Server.
# Ein NEUER Build-Time-VITE-Wert braucht hier ein eigenes ARG - `COPY . .` bringt
# keine .env mehr mit, aus der Vite ihn ziehen koennte.
ARG VITE_V2_AUDIO_MODE=""
ARG VITE_SOCKET_IO_SIGNALING_URL=""

COPY package*.json ./
# NOSONAR: Lifecycle-Skripte (mediasoup/esbuild) werden für den Build benötigt
RUN npm ci
# NOSONAR: Projekt-Build benötigt den vollständigen Kontext; .dockerignore filtert Secrets
COPY . .
# Fail-fast statt Augen zu: wenn .dockerignore fehlt/umgangen wird (z. B. Build aus
# einem anderen Kontext), bricht der Build hier ab, bevor Secrets in einem Layer
# landen. Erlaubt sind nur die Beispiel-Dateien.
RUN node -e "const fs=require('fs');const bad=fs.readdirSync('.').filter(f=>/^\.env($|\.)/.test(f)&&!/\.example$/.test(f));if(bad.length){console.error('SEC-2026-11-06-002: Secret-Dateien im Build-Kontext:',bad);process.exit(1)}"
RUN VITE_V2_AUDIO_MODE="$VITE_V2_AUDIO_MODE" \
    npm run build
# Kopiere optionale statische Assets nach dem Build, wenn sie vorhanden sind
RUN if [ -f static_assets/general_midi.sf2 ]; then mkdir -p dist/samples/instruments && cp static_assets/general_midi.sf2 dist/samples/instruments/; fi

# VisualMONK #5: Show-Merge nutzt ffmpeg (mehrere Clips zu einem mp4).
RUN apk add --no-cache ffmpeg

# Create non-root user
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
RUN chown -R appuser:appgroup /app
USER appuser

EXPOSE 8080
CMD ["npm", "start"]
