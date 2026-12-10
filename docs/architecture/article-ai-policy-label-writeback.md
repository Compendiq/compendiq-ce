# Article policy label write-back

```mermaid
sequenceDiagram
  participant API as Policy/create API
  participant DB as PostgreSQL authority
  participant CF as Confluence
  opt Confluence create publication (including recovery)
    API->>DB: purge guard, runtime, hierarchy SHARE, pin acknowledged Confluence ID
    API->>DB: discover or reserve child PK, lock child and referenced parent in PK order
    Note over DB: The parent alone is the durable target (empty for root)
  end
  API->>DB: lifecycle fence, visibility/edit authority, expected revision
  API->>DB: commit policy + canonical labels + durable label intent
  Note over DB: Bulk validation is all-or-nothing, creation uses default/explicit choice before canonicalization
  API->>CF: read labels, dispatch under intent ownership, verify result
  alt verified terminal result
    API->>DB: settle exact intent
    API-->>API: synchronization complete
  else failed/unreadable/uncertain
    API-->>API: synchronization pending + intent IDs
    Note over DB: Local restriction and label debt survive
  end
```

Confluence-off commits locally with zero upstream calls and no new remote debt.
Dedicated single/bulk policy writes reserve debt in the policy transaction;
interactive Confluence creation reserves it in the publication transaction.
Recovered creation also reserves the obligation. The CE core helper depends on
no domain service; the route and Confluence reconciler own remote I/O.

Local publication does not repeat the provider create. The walker and both
relocation binding assignments use the same per-Confluence-ID lock before
numeric lifecycle locks. The lock orders contenders; it proves neither
identity nor permission. Create completion and recovery check the receipt
and exact row before accepting a sync-first child. An authorized tighten of
a revision-zero child publishes its policy and evidence atomically; a later
policy revision is never replaced by the creator's initial choice.
The walker validates and uses one ordered, locked set of creator journals
without settling them or reserving their label debt.

Only a revision-guarded authorized new policy command may replace provably
undispatched policy-label debt. A stale or unauthorized command rolls back both
retirement and replacement. Started unversioned writes with unknown outcomes
remain unresolved; they are never blindly replayed. After the original runtime
is safely fenced, recovery may perform a first dispatch of no-start debt under
fresh authority and exact policy/content/lifecycle revision checks. Recovery
verifies labels without reapplying the historical policy. Generated-label
compensation retains sole ownership during policy supersession.

Creation validates the original incoming labels before inserting a canonical
label: ordinary labels do not manufacture an explicit `all` command. An
explicit authorized restrictive choice and unrelated labels are compatible;
real contradictory reserved labels remain a 422.

This is bounded application governance, not universal DLP, endpoint attestation,
verified residency or zero-egress proof. It cannot recall already-dispatched
bytes, identify unrelated pasted copies, or control modified clients/proxies.
Schema installation alone does not activate enforcement. Drain old workers and
backends and require policy-aware browser handshakes before coordinated rollout;
once restrictions exist, retain enforcement, pause AI, or forward-fix rather
than rolling back to a build that ignores policy.
