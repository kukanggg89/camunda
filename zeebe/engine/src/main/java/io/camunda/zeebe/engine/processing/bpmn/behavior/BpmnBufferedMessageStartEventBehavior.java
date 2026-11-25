/*
 * Copyright Camunda Services GmbH and/or licensed to Camunda Services GmbH under
 * one or more contributor license agreements. See the NOTICE file distributed
 * with this work for additional information regarding copyright ownership.
 * Licensed under the Camunda License 1.0. You may not use this file
 * except in compliance with the Camunda License 1.0.
 */
package io.camunda.zeebe.engine.processing.bpmn.behavior;

import io.camunda.zeebe.engine.processing.bpmn.BpmnElementContext;
import io.camunda.zeebe.engine.processing.common.EventHandle;
import io.camunda.zeebe.engine.processing.common.EventTriggerBehavior;
import io.camunda.zeebe.engine.processing.streamprocessor.writers.Writers;
import io.camunda.zeebe.engine.state.deployment.DeployedProcess;
import io.camunda.zeebe.engine.state.immutable.MessageStartEventSubscriptionState;
import io.camunda.zeebe.engine.state.immutable.MessageState;
import io.camunda.zeebe.engine.state.immutable.ProcessState;
import io.camunda.zeebe.engine.state.immutable.ProcessingState;
import io.camunda.zeebe.protocol.impl.record.value.message.MessageStartEventSubscriptionRecord;
import io.camunda.zeebe.stream.api.state.KeyGenerator;
import java.time.InstantSource;
import java.util.Optional;
import org.agrona.DirectBuffer;

public final class BpmnBufferedMessageStartEventBehavior {

  private final MessageState messageState;
  private final ProcessState processState;
  private final MessageStartEventSubscriptionState messageStartEventSubscriptionState;

  private final EventHandle eventHandle;
  private final InstantSource clock;

  public BpmnBufferedMessageStartEventBehavior(
      final ProcessingState processingState,
      final KeyGenerator keyGenerator,
      final EventTriggerBehavior eventTriggerBehavior,
      final BpmnStateBehavior stateBehavior,
      final Writers writers,
      final InstantSource clock) {
    messageState = processingState.getMessageState();
    processState = processingState.getProcessState();
    messageStartEventSubscriptionState = processingState.getMessageStartEventSubscriptionState();
    this.clock = clock;

    eventHandle =
        new EventHandle(
            keyGenerator,
            processingState.getEventScopeInstanceState(),
            writers,
            processState,
            eventTriggerBehavior,
            stateBehavior);
  }

  public Optional<DirectBuffer> findCorrelationKey(final BpmnElementContext context) {
    final var processInstanceKey = context.getProcessInstanceKey();
    return Optional.ofNullable(messageState.getProcessInstanceCorrelationKey(processInstanceKey));
  }

  public void correlateMessage(
      final BpmnElementContext context, final DirectBuffer correlationKey) {

    if (correlationKey != null) {
      // the process instance was created by a message with a correlation key
      // - other messages with same correlation key are not correlated to this process until this
      // instance is ended (process-correlation-key lock)
      // - now, after the instance is ended, correlate the next buffered message
      correlateNextBufferedMessage(correlationKey, context);
    }
  }

  private void correlateNextBufferedMessage(
      final DirectBuffer correlationKey, final BpmnElementContext context) {

<<<<<<< HEAD
    final var bpmnProcessId = context.getBpmnProcessId();
    final var process =
        processState.getLatestProcessVersionByProcessId(bpmnProcessId, context.getTenantId());
=======
  /**
   * Picks the next eligible buffered message-start message for the given {@code (process,
   * correlationKey)} and triggers it, if any.
   *
   * <p>Takes {@code bpmnProcessId} and {@code tenantId} directly rather than a {@link
   * BpmnElementContext} so it can be driven from contexts that have no completing element instance
   * to hand. Today the local process-correlation-key lock release runs on process-instance
   * completion (which supplies a context); the cross-partition lock release runs from a poll
   * response on {@code P_K} (which does not). Both need the same buffer pick-up behaviour.
   */
  public void correlateNextBufferedMessage(
      final DirectBuffer bpmnProcessId, final DirectBuffer correlationKey, final String tenantId) {

    final var process =
        processState.getLatestActiveProcessVersionByProcessId(bpmnProcessId, tenantId);
    if (process == null) {
      return;
    }

    findNextMessageToCorrelate(process, correlationKey).ifPresent(this::triggerCorrelation);
  }

  /**
   * Picks up buffered message-starts unblocked by a holder instance completing/terminating, for
   * both unblock reasons: the freed process-correlation-key lock and the freed Business ID. The
   * holder's own correlation key and businessId are captured by the caller <em>before</em> the
   * completion transition removes them.
   *
   * <p>A single completion may unblock a message in the correlation-key queue and, separately, a
   * message held only on the Business ID (which may carry a different correlation key, or none).
   * Both are re-driven. The Business ID hold of a freshly triggered start is applied via a
   * follow-up command and is therefore <em>not</em> visible within this processing step, so this
   * method must never trigger two starts carrying the same (freed) Business ID: when the
   * correlation-key candidate also carries the freed Business ID, only the lower-message-key of the
   * two is triggered; the other resumes on the next completion. Candidates carrying different
   * Business IDs are independent and may both start.
   */
  public void correlateNextBufferedMessagesOnCompletion(
      final BpmnElementContext context,
      final DirectBuffer correlationKey,
      final String businessId) {
    final var bpmnProcessId = context.getBpmnProcessId();
    final var tenantId = context.getTenantId();
    if (businessIdUniquenessEnabled && businessId != null && !businessId.isEmpty()) {
      // M16: this holder just released the businessId uniqueness lock on P_B. Report the release so
      // an ask blocked on it can measure its release-to-start latency; the recorder arms this only
      // while an ask is actually blocked, so uncontended completions are ignored. Reported before
      // the process-null guard below so the free is captured even when the latest version has since
      // drained.
      metrics.recordBusinessIdFreed(
          businessId, BufferUtil.bufferAsString(bpmnProcessId), tenantId, clock.millis());
    }
    final var process =
        processState.getLatestActiveProcessVersionByProcessId(bpmnProcessId, tenantId);
    if (process == null) {
      return;
    }
>>>>>>> 40faebf50 (fix: skip a draining latest version in call activities and buffered message starts)

    findNextMessageToCorrelate(process, correlationKey)
        .ifPresent(
            messageCorrelation -> {
              final var storedMessage = messageState.getMessage(messageCorrelation.messageKey);

              eventHandle.triggerMessageStartEvent(
                  messageCorrelation.subscriptionKey,
                  messageCorrelation.subscriptionRecord,
                  storedMessage.getMessageKey(),
                  storedMessage.getMessage().getNameBuffer(),
                  storedMessage.getMessage().getCorrelationKeyBuffer(),
                  storedMessage.getMessage().getVariablesBuffer());
            });
  }

  private Optional<Correlation> findNextMessageToCorrelate(
      final DeployedProcess process, final DirectBuffer correlationKey) {

    final var messageCorrelation = new Correlation();

    messageStartEventSubscriptionState.visitSubscriptionsByProcessDefinition(
        process.getKey(),
        subscription -> {
          final var subscriptionRecord = subscription.getRecord();
          final var messageName = subscriptionRecord.getMessageNameBuffer();

          messageState.visitMessages(
              subscriptionRecord.getTenantId(),
              messageName,
              correlationKey,
              storedMessage -> {
                // correlate the first message with same correlation key that was not correlated yet
                if (storedMessage.getMessage().getDeadline() > clock.millis()
                    && !messageState.existMessageCorrelation(
                        storedMessage.getMessageKey(), process.getBpmnProcessId())) {

                  // correlate the first published message across all message start events
                  // - using the message key to decide which message was published before
                  if (storedMessage.getMessageKey() < messageCorrelation.messageKey) {
                    messageCorrelation.messageKey = storedMessage.getMessageKey();
                    messageCorrelation.subscriptionKey = subscription.getKey();
                    messageCorrelation.subscriptionRecord.wrap(subscription.getRecord());
                  }

                  return false;
                }

                return true;
              });
        });

    if (messageCorrelation.subscriptionKey > 0) {
      return Optional.of(messageCorrelation);
    } else {
      return Optional.empty();
    }
  }

  private static final class Correlation {
    private long messageKey = Long.MAX_VALUE;
    private long subscriptionKey = -1L;
    private final MessageStartEventSubscriptionRecord subscriptionRecord =
        new MessageStartEventSubscriptionRecord();
  }
}
