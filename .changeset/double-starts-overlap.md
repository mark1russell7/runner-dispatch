---
"@mark1russell7/runner-dispatch": patch
---

The count of the double starts takes only machines that were there at one time.
A dispatcher with the new option `wall` writes the wall time of its clock into each report and each record, as the field `epoch`.
`countDoubleStarts` compares the lives of the machines on that wall clock. The new field `unproven` counts the jobs whose records have no `epoch`.
