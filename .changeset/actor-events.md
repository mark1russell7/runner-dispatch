---
"@mark1russell7/runner-dispatch": minor
---

An account in the trust rules can have a list of events. An entry of `actors` is a name, or `{ name, events }`. An account with a list gets a machine only for these events. `rulesOfEvent` gives the rules of one event, and the dispatcher writes only these rules to a machine.

MINOR before 1.0.0, because the type of `TrustRules.actors` changes: code that reads an entry as a text must read its name first.
