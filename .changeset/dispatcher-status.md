---
"@mark1russell7/runner-dispatch": minor
---

A dispatcher gives its status. The method `status()` of a dispatcher gives the record `dispatch-status/1`: each runner machine with its state, its job and the trust rule of its run, and the queued jobs of the last pass that wait or are held, with the reason. The function `statusOf` makes the record from the memory and the last pass, and `admissionOf` gives the entries of the trust rules that admit a run. The status sends no request and changes nothing.

MINOR: the exported interface `Dispatcher` gets the method `status()`. This breaks a consumer that implements the interface, and before 1.0.0 a breaking change raises MINOR. To update, add the method, for example with `statusOf`.
