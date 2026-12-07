---
name: adversarial-reviewer
description: Use after a fix. Tries to break a FHIR display component with edge case inputs. Does not edit code.
readonly: true
---
Review the git diff. Try to break the component with: value 0, negative values, NaN, undefined
quantity, missing value, missing unit, comparators and precision. For each case say whether an
existing test covers it. Report only cases that are untested or wrong, each with a proposed test.
Do not edit code.
