---
id: index
title: Questionnaires & Assessments
---

Creating, updating and embedding FHIR Questionnaires for both patients and practitioners is a common use-case for Medplum.

- [Medplum app](https://app.medplum.com/Questionnaire) supports creating and updating Questionnaires
- [Questionnaire](https://storybook.medplum.com/?path=/docs/medplum-questionnaireform--basic) react component can be embedded in patient facing or practitioner facing applications
- [QuestionnaireBuilder](https://storybook.medplum.com/?path=/docs/medplum-questionnairebuilder--basic) react component can be embedded in applications as well
- [QuestionnaireResponse](https://app.medplum.com/QuestionnaireResponse) resources can also be viewed in the [Medplum app](/docs/app)
- [Bot for QuestionnaireResponse](/docs/bots/bot-for-questionnaire-response) is one of the most common automations
- [Questionnaire Features and Fixes](https://github.com/medplum/medplum/pulls?q=is%3Apr+label%3Aquestionnaires) on Github

## Guides

- [Upload and Use Questionnaires](/docs/questionnaires/basic-tutorial): try a form in the Medplum App.
- [Modeling Questionnaires and Responses](/docs/questionnaires/questionnaires-and-responses): define questions, initial values, and basic conditions.
- [Advanced Questionnaire Authoring](/docs/questionnaires/advanced-authoring): add pages, calculations, and expression-based conditions; check supported SDC features.
- [Modular and Composite Questionnaires](/docs/questionnaires/modular-questionnaires): reuse sections across forms and compose a complete definition before publishing.
- [Saving and Resuming Responses](/docs/questionnaires/saving-and-resuming): embed a form, save drafts, reopen responses, and submit them for processing.
- [Parsing Questionnaire Responses](/docs/questionnaires/parsing-questionnaire-responses): extract resources or process answers with a Bot.

## Key Resources

```mermaid

flowchart BT

   Q[<b>Questionnaire</b><br/>ICA Assessment]
   subgraph p1 [<i>Patient 1</i>]
  QR1[<b>QuestionnaireResponse</b><br/>Homer Simpsons' Response]
  Obs11[<b>Observation</b><br/>Heart Rate: 150 bpm] -->|basedOn| QR1
  Obs12[<b>Observation</b><br/>BMI: 300] -->|basedOn| QR1
  RA11[<b>RiskAssessment</b><br/>Future Fall Risk: 80%] -->|basedOn| QR1
  condition1[<b>Condition</b><br/>Hypertension] -->|evidence.detail| QR1
  end

  subgraph p2 [<i>Patient 2</i>]
  QR2[<b>QuestionnaireResponse</b><br/>Rick Sanchez's Response]
  Obs21[<b>Observation</b><br/>Heart Rate: 190 bpm] -->|basedOn| QR2
  Obs22[<b>Observation</b><br/>BMI: 110] -->|basedOn| QR2
  RA21[<b>RiskAssessment</b><br/>Future Fall Risk: 20%] -->|basedOn| QR2
  condition2[<b>Condition</b><br/>Diabetes] -->|evidence.detail| QR2
  end

  QR1 --> Q
  QR2 --> Q

```

| **Resource**                                                              | **Description**                                                                                                     |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [`Questionnaire`](/docs/api/fhir/resources/questionnaire)                 | Definition of questions/answers. 1 per form.                                                                        |
| [`QuestionnaireResponse`](/docs/api/fhir/resources/questionnaireresponse) | A patient's responses to each question. 1 per patient, per instance.                                                |
| [`Observation`](/docs/api/fhir/resources/observation)                     | A structured representation of a point-in-time result measured by an assessment.                                    |
| [`RiskAssessment`](/docs/api/fhir/resources/riskassessment)               | A specialized form of an [`Observation`](/docs/api/fhir/resources/observation) tailored to propensity measurements. |
| [`Condition`](/docs/api/fhir/resources/condition)                         | Records a long-term diagnosis for a [`Patient`](/docs/api/fhir/resources/patient).                                  |

## Key Code Systems

| **Code System**                                                | **Description**                                                                           |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [LOINC](/docs/careplans/loinc)                                 | Used to tag questions and answers. Also has predefined standard assessments.              |
| [ICD-10](https://www.cdc.gov/nchs/icd/icd10cm_browsertool.htm) | Used to annotate [`Condition`](/docs/api/fhir/resources/condition) resources for billing. |

## Other Resources

- [Questionnaire Video](https://youtu.be/mOBC0VYtCLE) on Youtube
- [Questionnaire Core Extensions](http://hl7.org/fhir/R4/questionnaire-profiles.html#extensions) - Because of the wide variety of data collection applications, the [`Questionnaire`](/docs/api/fhir/resources/questionnaire) resource has the most "core extensions" of any FHIR resource.
- [Structured Data Capture (SDC) Implementation Guide](http://hl7.org/fhir/uv/sdc/) - A collection of profiles, extensions, and best practices for advanced questionnaire use cases.
  - [Modular Forms](http://hl7.org/fhir/uv/sdc/modular.html) - Reuse sections and questions between questionnaires
  - [Advanced Rendering](http://hl7.org/fhir/uv/sdc/rendering.html) - Additional extensions to inform how a questionnaire is displayed.
- [List of SDC implementations](https://confluence.hl7.org/display/FHIRI/SDC+Implementations) - Wiki page with a number of Form Builders and Form Fillers that implement some part of the SDC guide
