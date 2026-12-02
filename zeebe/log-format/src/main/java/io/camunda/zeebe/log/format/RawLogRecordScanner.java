/*
 * Copyright Camunda Services GmbH and/or licensed to Camunda Services GmbH under
 * one or more contributor license agreements. See the NOTICE file distributed
 * with this work for additional information regarding copyright ownership.
 * Licensed under the Camunda License 1.0. You may not use this file
 * except in compliance with the Camunda License 1.0.
 */
package io.camunda.zeebe.log.format;

import static java.nio.ByteOrder.LITTLE_ENDIAN;

import io.camunda.zeebe.log.format.framing.DataFrameDescriptor;
import io.camunda.zeebe.log.format.framing.LogEntryDescriptor;
import java.util.Objects;
import org.agrona.DirectBuffer;
import org.jspecify.annotations.Nullable;

/** Zero-allocation cursor for encoded log records inside a Raft application entry's data. */
final class RawLogRecordScanner {

  static final RawLogRecordCursor<RuntimeException> EMPTY_CURSOR = () -> null;

  private static final int MIN_RECORD_LENGTH =
      DataFrameDescriptor.HEADER_LENGTH + LogEntryDescriptor.headerLength(0);

  private RawLogRecordScanner() {}

  static RawLogRecordCursor<RuntimeException> open(final DirectBuffer applicationData) {
    Objects.requireNonNull(applicationData, "applicationData");
    return new BufferCursor(applicationData);
  }

  private static long alignedLength(final int recordLength) {
    final long alignmentMask = DataFrameDescriptor.FRAME_ALIGNMENT - 1L;
    return ((long) recordLength + alignmentMask) & ~alignmentMask;
  }

  private static final class BufferCursor implements RawLogRecordCursor<RuntimeException> {

    private final DirectBuffer applicationData;
    private final int capacity;
    private final FlyweightRawLogRecord record = new FlyweightRawLogRecord();
    private int offset;

    BufferCursor(final DirectBuffer applicationData) {
      this.applicationData = applicationData;
      capacity = applicationData.capacity();
    }

    @Override
    public @Nullable RawLogRecord next() {
      if (offset >= capacity) {
        return null;
      }
      SbeDecoderSupport.require(
          applicationData, offset, DataFrameDescriptor.HEADER_LENGTH, "a log record's header");
      final int recordLength =
          applicationData.getInt(DataFrameDescriptor.lengthOffset(offset), LITTLE_ENDIAN);
      if (recordLength < MIN_RECORD_LENGTH) {
        throw new MalformedLogEntryException(
            "Expected a log record of at least %d bytes at byte %d, but got %d bytes"
                .formatted(MIN_RECORD_LENGTH, offset, recordLength));
      }
      final long alignedLength = alignedLength(recordLength);
      SbeDecoderSupport.require(applicationData, offset, alignedLength, "a log record");

      final int messageOffset = DataFrameDescriptor.messageOffset(offset);
      final int metadataLength =
          LogEntryDescriptor.getMetadataLength(applicationData, messageOffset);
      final int maxMetadataLength = recordLength - MIN_RECORD_LENGTH;
      if (metadataLength < 0 || metadataLength > maxMetadataLength) {
        throw new MalformedLogEntryException(
            "Expected the metadata of the log record at byte %d to fit its %d payload bytes, but it has %d bytes"
                .formatted(offset, maxMetadataLength, metadataLength));
      }
      final int valueLength = maxMetadataLength - metadataLength;
      record.wrap(applicationData, offset, messageOffset, metadataLength, valueLength);
      offset += (int) alignedLength;
      return record;
    }

    @Override
    public void close() {
      offset = capacity;
    }
  }

  private static final class FlyweightRawLogRecord implements RawLogRecord {

    @SuppressWarnings("NullAway.Init")
    private DirectBuffer buffer;

    private int recordOffset;
    private int messageOffset;
    private int metadataLength;
    private int valueLength;

    void wrap(
        final DirectBuffer buffer,
        final int recordOffset,
        final int messageOffset,
        final int metadataLength,
        final int valueLength) {
      this.buffer = buffer;
      this.recordOffset = recordOffset;
      this.messageOffset = messageOffset;
      this.metadataLength = metadataLength;
      this.valueLength = valueLength;
    }

    @Override
    public short version() {
      return LogEntryDescriptor.getVersion(buffer, messageOffset);
    }

    @Override
    public boolean shouldSkipProcessing() {
      return LogEntryDescriptor.shouldSkipProcessing(buffer, messageOffset);
    }

    @Override
    public long position() {
      return LogEntryDescriptor.getPosition(buffer, recordOffset);
    }

    @Override
    public long sourceRecordPosition() {
      return LogEntryDescriptor.getSourceEventPosition(buffer, messageOffset);
    }

    @Override
    public long key() {
      return LogEntryDescriptor.getKey(buffer, messageOffset);
    }

    @Override
    public long timestamp() {
      return LogEntryDescriptor.getTimestamp(buffer, messageOffset);
    }

    @Override
    public DirectBuffer metadataBuffer() {
      return buffer;
    }

    @Override
    public int metadataOffset() {
      return LogEntryDescriptor.metadataOffset(messageOffset);
    }

    @Override
    public int metadataLength() {
      return metadataLength;
    }

    @Override
    public DirectBuffer valueBuffer() {
      return buffer;
    }

    @Override
    public int valueOffset() {
      return LogEntryDescriptor.valueOffset(messageOffset, metadataLength);
    }

    @Override
    public int valueLength() {
      return valueLength;
    }
  }
}
