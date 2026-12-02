/*
 * Copyright Camunda Services GmbH and/or licensed to Camunda Services GmbH under
 * one or more contributor license agreements. See the NOTICE file distributed
 * with this work for additional information regarding copyright ownership.
 * Licensed under the Camunda License 1.0. You may not use this file
 * except in compliance with the Camunda License 1.0.
 */
package io.camunda.zeebe.log.format;

import java.util.Objects;
import org.agrona.DirectBuffer;

/**
 * Decoded envelope of one Raft log entry ({@code RaftLogEntry} in {@code raft-entry-schema.xml}).
 */
public sealed interface RaftEntry {

  /** The Raft term in which this entry was appended. */
  long term();

  /**
   * Decodes one Raft entry ({@code RaftLogEntry} followed by its entry body, if any).
   *
   * @throws MalformedLogEntryException if the bytes are truncated or do not encode a valid Raft
   *     entry
   */
  static RaftEntry readFrom(final DirectBuffer buffer) {
    return SbeDecoderSupport.readRaftEntry(buffer);
  }

  /**
   * Opens a {@link RawLogRecordCursor} over the encoded log records carried by this entry.
   * Configuration and initial entries return an empty cursor.
   */
  default RawLogRecordCursor<RuntimeException> records() {
    return RawLogRecordScanner.EMPTY_CURSOR;
  }

  /**
   * An application entry carrying a sequence of encoded log stream records.
   *
   * <p>{@link #applicationData()} is a zero-copy view over the input buffer.
   */
  record Application(
      long term, long lowestPosition, long highestPosition, DirectBuffer applicationData)
      implements RaftEntry {

    public Application {
      Objects.requireNonNull(applicationData, "applicationData");
    }

    @Override
    public RawLogRecordCursor<RuntimeException> records() {
      return RawLogRecord.readFrom(applicationData);
    }
  }

  /** A Raft cluster configuration entry (holds no application records). */
  record Configuration(long term, long timestamp) implements RaftEntry {}

  /** A leader initial no-op entry (holds no application records). */
  record Initial(long term) implements RaftEntry {}
}
