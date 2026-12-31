---
id: index
title: Messaging & Communications
weight: 10
---

{{< tip title="Planning this workflow?" >}}
The [Messaging & Communications Decision Guide](/docs/decision-guides/messaging) walks through requirements questions and FHIR modeling decisions for messaging — use it alongside these docs.
{{< /tip >}}

FHIR supports messaging workflows through the [Communication](/docs/api/fhir/resources/communication) resource. This resource allows your system to manage message content and metadata in a format independent of its medium (email, SMS, chat, etc.). For more information on the data model, see [Messaging Data Model](/docs/communications/messaging-data-model).

These [Communications](/docs/api/fhir/resources/communication) can also be structured to support a variety of use cases, including:

- [Thread lifecycle, participants, and access control](/docs/communications/thread-lifecycle-participants-access-control)
- [Searching and querying message threads](/docs/communications/searching-and-querying-threads)
- [Message Response Tracking and Routing](/docs/communications/message-response-tracking-and-routing)
- [Message attachments](/docs/communications/sending-messages-and-attachments)
- [Message editing and drafts](/docs/communications/message-editing-and-drafts)
- [Read receipts and message status](/docs/communications/read-receipts-and-message-status)
- [Messaging automations](/docs/communications/messaging-automations)
- [Omni-channel messaging](/docs/communications/external-messaging-integration-patterns) (SMS, email, webhooks)
- [Asynchronous encounters](/docs/communications/async-encounters)
- Real-time notifications using Websockets

<div class="responsive-iframe-wrapper">
  <iframe width="560" height="315" src="https://www.youtube-nocookie.com/embed/ZrMKhl6-Co0?start=0" title="YouTube video player" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen/>
</div>

## Reference

- [Contact Center Video](https://youtu.be/ZrMKhl6-Co0) on Youtube
- [Communications Features and Fixes](https://github.com/medplum/medplum/pulls?q=is%3Apr+label%3Acommunications) on Github includes sample data.
