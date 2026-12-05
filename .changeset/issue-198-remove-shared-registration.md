---
"@search-docs/db-engine": major
---

Remove the obsolete shared storage registration APIs and registration identity options. Normal connections no longer register; exceptional maintenance retains exclusive coordination and durable markers. Existing `users` artifacts are ignored, not deleted.
