# Sealed Secrets

`SealedSecret` manifests land here, one file per migrated Secret. Each
is safe to commit — the payload is encrypted with the cluster's
sealed-secrets public key and can only be decrypted by the controller
running in the `sealed-secrets` namespace.

Produced by `kubeseal --controller-name sealed-secrets --controller-namespace sealed-secrets`,
never hand-written.

## Inventory

| File | Namespace | Purpose |
|---|---|---|
| `github-pr-generator-token.sealed.yaml` | `argocd` | Fine-grained GitHub PAT for the `pr-lanes` and `lab-lanes` ApplicationSet PR generators |
| `sl-ledger-credentials.sealed.yaml` | `sl-ledger` | Postgres user/password and Redis password for the java-hands-on ledger (`k3s/apps/sl-ledger`) |

This directory is the source of the **always-on** `sealed-secrets`
Application, so every file here must target a namespace that always exists.
The lab's credential (`lab-db-credentials`) lives with its bundle instead —
`k3s/apps/lab-environment/k8s/lab-db-credentials.sealed.yaml`, a PreSync
hook at wave -2 — because `lab-environment` exists only while the demo is
up, and an always-on Application pointed at a missing namespace fails every
sync. Same `kubeseal` flow, different life cycle.
