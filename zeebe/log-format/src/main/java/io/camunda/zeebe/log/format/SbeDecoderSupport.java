/*
 * Copyright Camunda Services GmbH and/or licensed to Camunda Services GmbH under
 * one or more contributor license agreements. See the NOTICE file distributed
 * with this work for additional information regarding copyright ownership.
 * Licensed under the Camunda License 1.0. You may not use this file
 * except in compliance with the Camunda License 1.0.
 */
package io.camunda.zeebe.log.format;

import static java.nio.ByteOrder.LITTLE_ENDIAN;

import io.atomix.raft.storage.serializer.ApplicationEntryDecoder;
import io.atomix.raft.storage.serializer.ConfigurationEntryDecoder;
import io.atomix.raft.storage.serializer.EntryType;
import io.atomix.raft.storage.serializer.GroupSizeEncodingDecoder;
import io.atomix.raft.storage.serializer.MemberType;
import io.atomix.raft.storage.serializer.RaftLogEntryDecoder;
import io.atomix.raft.storage.serializer.VarDataEncodingDecoder;
import io.camunda.zeebe.journal.file.MessageHeaderDecoder;
import io.camunda.zeebe.journal.file.RecordDataDecoder;
import java.util.Objects;
import java.util.function.IntSupplier;
import org.agrona.DirectBuffer;
import org.agrona.concurrent.UnsafeBuffer;
import org.agrona.sbe.MessageDecoderFlyweight;

/**
 * Validated SBE decoding helpers for {@link JournalRecord} and {@link RaftEntry}. Minimum block
 * lengths are pinned to the v0 fields actually accessed, while each message's own header {@code
 * blockLength} advances past any fields added by newer brokers (preserving both backward and
 * forward SBE compatibility).
 */
final class SbeDecoderSupport {

  private static final int MIN_RECORD_DATA_BLOCK_LENGTH =
      RecordDataDecoder.asqnEncodingOffset() + RecordDataDecoder.asqnEncodingLength();
  private static final int MIN_RAFT_LOG_ENTRY_BLOCK_LENGTH =
      RaftLogEntryDecoder.typeEncodingOffset() + RaftLogEntryDecoder.typeEncodingLength();
  private static final int MIN_APPLICATION_ENTRY_BLOCK_LENGTH =
      ApplicationEntryDecoder.highestAsqnEncodingOffset()
          + ApplicationEntryDecoder.highestAsqnEncodingLength();
  private static final int MIN_CONFIGURATION_ENTRY_BLOCK_LENGTH =
      ConfigurationEntryDecoder.timestampEncodingOffset()
          + ConfigurationEntryDecoder.timestampEncodingLength();
  private static final int MIN_NEW_MEMBER_BLOCK_LENGTH =
      ConfigurationEntryDecoder.NewMembersDecoder.updatedEncodingOffset()
          + ConfigurationEntryDecoder.NewMembersDecoder.updatedEncodingLength();
  private static final int MIN_OLD_MEMBER_BLOCK_LENGTH =
      ConfigurationEntryDecoder.OldMembersDecoder.updatedEncodingOffset()
          + ConfigurationEntryDecoder.OldMembersDecoder.updatedEncodingLength();

  private SbeDecoderSupport() {}

  static JournalRecord readJournalRecord(final DirectBuffer buffer) {
    Objects.requireNonNull(buffer, "buffer");
    final var recordData = new RecordDataDecoder();
    wrapMessage(buffer, 0, recordData, MIN_RECORD_DATA_BLOCK_LENGTH, "journal record");
    requireVarData(
        buffer,
        recordData.limit(),
        RecordDataDecoder.dataHeaderLength(),
        recordData::dataLength,
        "journal record's data");
    final var data = new UnsafeBuffer();
    recordData.wrapData(data);
    requireExactEndForKnownVersion(
        buffer,
        recordData.limit(),
        recordData.actingVersion(),
        RecordDataDecoder.SCHEMA_VERSION,
        "journal record");
    return new JournalRecord(recordData.index(), recordData.asqn(), data);
  }

  static RaftEntry readRaftEntry(final DirectBuffer buffer) {
    Objects.requireNonNull(buffer, "buffer");
    final var raftLogEntry = new RaftLogEntryDecoder();
    wrapMessage(buffer, 0, raftLogEntry, MIN_RAFT_LOG_ENTRY_BLOCK_LENGTH, "Raft entry");
    final long term = raftLogEntry.term();
    return switch (raftLogEntry.type()) {
      case ApplicationEntry -> readApplicationEntry(buffer, raftLogEntry.limit(), term);
      case ConfigurationEntry -> readConfigurationEntry(buffer, raftLogEntry.limit(), term);
      case InitialEntry -> {
        requireExactEndForKnownVersion(
            buffer,
            raftLogEntry.limit(),
            raftLogEntry.actingVersion(),
            RaftLogEntryDecoder.SCHEMA_VERSION,
            "initial entry");
        yield new RaftEntry.Initial(term);
      }
      case NULL_VAL, SBE_UNKNOWN ->
          throw new MalformedLogEntryException(
              "Expected a Raft entry of type %d, %d or %d, but got type %d"
                  .formatted(
                      EntryType.ApplicationEntry.value(),
                      EntryType.ConfigurationEntry.value(),
                      EntryType.InitialEntry.value(),
                      raftLogEntry.typeRaw()));
    };
  }

  private static RaftEntry.Application readApplicationEntry(
      final DirectBuffer buffer, final int offset, final long term) {
    final var applicationEntry = new ApplicationEntryDecoder();
    wrapMessage(
        buffer, offset, applicationEntry, MIN_APPLICATION_ENTRY_BLOCK_LENGTH, "application entry");
    requireVarData(
        buffer,
        applicationEntry.limit(),
        ApplicationEntryDecoder.applicationDataHeaderLength(),
        applicationEntry::applicationDataLength,
        "application entry's data");
    final var data = new UnsafeBuffer();
    applicationEntry.wrapApplicationData(data);
    requireExactEndForKnownVersion(
        buffer,
        applicationEntry.limit(),
        applicationEntry.actingVersion(),
        ApplicationEntryDecoder.SCHEMA_VERSION,
        "application entry");
    return new RaftEntry.Application(
        term, applicationEntry.lowestAsqn(), applicationEntry.highestAsqn(), data);
  }

  private static RaftEntry.Configuration readConfigurationEntry(
      final DirectBuffer buffer, final int offset, final long term) {
    final var configEntry = new ConfigurationEntryDecoder();
    wrapMessage(
        buffer, offset, configEntry, MIN_CONFIGURATION_ENTRY_BLOCK_LENGTH, "configuration entry");
    final long timestamp = configEntry.timestamp();
    skipMembersGroup(
        buffer,
        configEntry,
        MIN_NEW_MEMBER_BLOCK_LENGTH,
        ConfigurationEntryDecoder.NewMembersDecoder.typeEncodingOffset(),
        "configuration entry's newMembers");
    if (configEntry.actingVersion() >= ConfigurationEntryDecoder.oldMembersDecoderSinceVersion()) {
      skipMembersGroup(
          buffer,
          configEntry,
          MIN_OLD_MEMBER_BLOCK_LENGTH,
          ConfigurationEntryDecoder.OldMembersDecoder.typeEncodingOffset(),
          "configuration entry's oldMembers");
    }
    requireExactEndForKnownVersion(
        buffer,
        configEntry.limit(),
        configEntry.actingVersion(),
        ConfigurationEntryDecoder.SCHEMA_VERSION,
        "configuration entry");
    return new RaftEntry.Configuration(term, timestamp);
  }

  private static void skipMembersGroup(
      final DirectBuffer buffer,
      final ConfigurationEntryDecoder decoder,
      final int minBlockLength,
      final int typeEncodingOffset,
      final String groupName) {
    final int headerOffset = decoder.limit();
    require(buffer, headerOffset, GroupSizeEncodingDecoder.ENCODED_LENGTH, groupName + " header");
    final var groupHeader = new GroupSizeEncodingDecoder().wrap(buffer, headerOffset);
    final int blockLength = groupHeader.blockLength();
    final int count = groupHeader.numInGroup();
    if (count > 0 && blockLength < minBlockLength) {
      throw new MalformedLogEntryException(
          "Expected %s block of at least %d bytes, but got %d bytes"
              .formatted(groupName, minBlockLength, blockLength));
    }
    int offset = headerOffset + GroupSizeEncodingDecoder.ENCODED_LENGTH;
    for (int i = 0; i < count; i++) {
      require(buffer, offset, blockLength, groupName + " entry");
      final short rawType = (short) (buffer.getByte(offset + typeEncodingOffset) & 0xFF);
      final var memberType = MemberType.get(rawType);
      if (memberType == MemberType.NULL_VAL
          || (memberType == MemberType.SBE_UNKNOWN
              && decoder.actingVersion() <= ConfigurationEntryDecoder.SCHEMA_VERSION)) {
        throw new MalformedLogEntryException(
            "Expected a valid %s member type, but got %d".formatted(groupName, rawType));
      }
      offset += blockLength;
      final int varDataHeaderLen = VarDataEncodingDecoder.lengthEncodingLength();
      require(buffer, offset, varDataHeaderLen, groupName + " memberId length");
      final long idLength = Integer.toUnsignedLong(buffer.getInt(offset, LITTLE_ENDIAN));
      offset += varDataHeaderLen;
      require(buffer, offset, idLength, groupName + " memberId");
      offset += (int) idLength;
    }
    decoder.limit(offset);
  }

  private static void wrapMessage(
      final DirectBuffer buffer,
      final int offset,
      final MessageDecoderFlyweight decoder,
      final int minBlockLength,
      final String message) {
    require(buffer, offset, MessageHeaderDecoder.ENCODED_LENGTH, "the " + message + "'s header");
    final var header = new MessageHeaderDecoder().wrap(buffer, offset);
    if (header.schemaId() != decoder.sbeSchemaId()
        || header.templateId() != decoder.sbeTemplateId()) {
      throw new MalformedLogEntryException(
          "Expected a %s (schema %d, template %d), but got schema %d, template %d"
              .formatted(
                  message,
                  decoder.sbeSchemaId(),
                  decoder.sbeTemplateId(),
                  header.schemaId(),
                  header.templateId()));
    }
    if (header.blockLength() < minBlockLength) {
      throw new MalformedLogEntryException(
          "Expected a %s block of at least %d bytes, but got %d bytes"
              .formatted(message, minBlockLength, header.blockLength()));
    }
    final int blockOffset = offset + header.encodedLength();
    require(buffer, blockOffset, header.blockLength(), "the " + message + "'s block");
    decoder.wrap(buffer, blockOffset, header.blockLength(), header.version());
  }

  private static void requireExactEndForKnownVersion(
      final DirectBuffer buffer,
      final int endOffset,
      final int actingVersion,
      final int schemaVersion,
      final String message) {
    if (actingVersion <= schemaVersion && endOffset != buffer.capacity()) {
      throw new MalformedLogEntryException(
          "Expected %s to end at byte %d, but %d trailing bytes remain"
              .formatted(message, endOffset, buffer.capacity() - endOffset));
    }
  }

  static void require(
      final DirectBuffer buffer, final int offset, final long length, final String what) {
    final long remaining = (long) buffer.capacity() - offset;
    if (offset < 0 || length < 0 || length > remaining) {
      throw new MalformedLogEntryException(
          "Expected %s of %d bytes at byte %d, but only %d bytes remain"
              .formatted(what, length, offset, Math.max(0L, remaining)));
    }
  }

  private static void requireVarData(
      final DirectBuffer buffer,
      final int offset,
      final int headerLength,
      final IntSupplier length,
      final String data) {
    require(buffer, offset, headerLength, "the length of the " + data);
    require(
        buffer, offset + headerLength, Integer.toUnsignedLong(length.getAsInt()), "the " + data);
  }
}
