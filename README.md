# homelab-workout

Multi-user strength and running notebook. Inspiration: openGym and wger; clean custom project, not a fork.

## Scope
- Support multiple users with equipment profiles per user and gym location.
- Filter exercises to equipment available at home or a selected gym.
- Log strength sets with independently varied weights, including pyramid/drop sets, and rest timers.
- Log running tracks and intervals with distance, active run time, and rest time alongside strength sessions.

## Operations
- Expose Prometheus metrics at `/metrics`.
- Emit structured JSON logs for VictoriaLogs.

## Status
Repository starter; application implementation is pending.
