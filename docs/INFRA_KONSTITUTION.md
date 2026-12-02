# GPU-Infrastruktur-Konstitution (Provider: Vast, `deploy/gpu-provider.json`)

> Audit-Abgleich 2026-12-02: Der Titel lautete historisch „RunPod-Infrastruktur-Konstitution“. Wo unten „RunPod“ steht, gilt die Regel für den konfigurierten GPU-Provider (Vast). Die 8-EUR/h-Grenze gilt für die GPU-Flotte ohne Hetzner/Supabase; die 10-EUR/h-Grenze im README ist die Gesamtgrenze inklusive Hetzner.

**Einzig gueltige GPU-Konfiguration:** [pod-fleet.json](../deploy/gpu/pod-fleet.json). **Einzig gueltige aktive Modell-Registry:** [model_manifest.json](../services/audiomonastry-ai-runtime/model_manifest.json). Acht Rollen auf acht GPU-Instanzen.

**Neue harte Kostenregel: maximal 8,00 EUR/h fuer alle RunPod-Instanzen ZUSAMMEN**, einschliesslich budgetiertem Steuerfaktor und Kostenpuffer. Keine USD/h-Grenze je einzelne GPU. Vor Start reale RunPod-Angebote kontrollieren und GPU-Test-Gates bestehen; GPU-Verfuegbarkeit ist nicht garantiert.

Hetzner App, SFU, Medienserver, Edge, R2 und Supabase bleiben unveraendert.
