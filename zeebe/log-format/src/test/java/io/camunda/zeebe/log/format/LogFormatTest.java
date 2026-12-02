/*
 * Copyright Camunda Services GmbH and/or licensed to Camunda Services GmbH under
 * one or more contributor license agreements. See the NOTICE file distributed
 * with this work for additional information regarding copyright ownership.
 * Licensed under the Camunda License 1.0. You may not use this file
 * except in compliance with the Camunda License 1.0.
 */
package io.camunda.zeebe.log.format;

import static java.nio.ByteOrder.LITTLE_ENDIAN;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.atomix.raft.storage.serializer.ApplicationEntryEncoder;
import io.atomix.raft.storage.serializer.ConfigurationEntryEncoder;
import io.atomix.raft.storage.serializer.EntryType;
import io.atomix.raft.storage.serializer.MemberType;
import io.atomix.raft.storage.serializer.RaftLogEntryEncoder;
import io.camunda.zeebe.journal.file.MessageHeaderEncoder;
import io.camunda.zeebe.journal.file.RecordDataEncoder;
import io.camunda.zeebe.log.format.framing.DataFrameDescriptor;
import io.camunda.zeebe.log.format.framing.LogEntryDescriptor;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import net.jqwik.api.Arbitraries;
import net.jqwik.api.Arbitrary;
import net.jqwik.api.Combinators;
import net.jqwik.api.ForAll;
import net.jqwik.api.Property;
import net.jqwik.api.Provide;
import org.agrona.DirectBuffer;
import org.agrona.ExpandableArrayBuffer;
import org.agrona.MutableDirectBuffer;
import org.agrona.concurrent.UnsafeBuffer;
import org.junit.jupiter.api.Test;

final class LogFormatTest {

  @Property(tries = 150)
  void shouldRoundTripJournalRecordRaftEntryAndRawRecords(
      @ForAll("records") final List<TestRecord> expectedRecords) {
    // given
    final var appData = encodeRecords(expectedRecords, 100L);
    final var raftBytes =
        encodeApplicationEntry(7L, 100L, 100L + expectedRecords.size() - 1, appData);
    final var journalBytes = encodeJournalRecord(42L, 100L, raftBytes);

    // also wrap inside a non-zero offset slice to verify relative indexing
    final var padded = new byte[19 + journalBytes.capacity() + 11];
    journalBytes.getBytes(0, padded, 19, journalBytes.capacity());
    final var sliced = new UnsafeBuffer(padded, 19, journalBytes.capacity());

    // when
    final var journalRecord = JournalRecord.readFrom(sliced);
    final var raftEntry = journalRecord.readRaftEntry();
    final var scanned = new ArrayList<CapturedRecord>();
    final var seenInstances = new ArrayList<RawLogRecord>();
    try (var cursor = raftEntry.records()) {
      for (RawLogRecord record; (record = cursor.next()) != null; ) {
        seenInstances.add(record);
        scanned.add(CapturedRecord.of(record));
      }
    }

    // then
    assertThat(journalRecord.index()).isEqualTo(42L);
    assertThat(journalRecord.asqn()).isEqualTo(100L);
    assertThat(raftEntry).isInstanceOf(RaftEntry.Application.class);
    final var app = (RaftEntry.Application) raftEntry;
    assertThat(app.term()).isEqualTo(7L);
    assertThat(app.lowestPosition()).isEqualTo(100L);
    assertThat(app.highestPosition()).isEqualTo(100L + expectedRecords.size() - 1);

    // single reused flyweight instance across the traversal
    assertThat(seenInstances).hasSize(expectedRecords.size());
    final var firstInstance = seenInstances.getFirst();
    assertThat(seenInstances).allSatisfy(instance -> assertThat(instance).isSameAs(firstInstance));

    assertThat(scanned).hasSize(expectedRecords.size());
    for (int i = 0; i < expectedRecords.size(); i++) {
      final var expected = expectedRecords.get(i);
      final var actual = scanned.get(i);
      assertThat(actual.version()).isEqualTo((short) 1);
      assertThat(actual.shouldSkipProcessing()).isEqualTo(expected.skipProcessing());
      assertThat(actual.position()).isEqualTo(100L + i);
      assertThat(actual.sourceRecordPosition()).isEqualTo(expected.sourceRecordPosition());
      assertThat(actual.key()).isEqualTo(expected.key());
      assertThat(actual.timestamp()).isEqualTo(expected.timestamp());
      assertThat(actual.metadata()).isEqualTo(expected.metadata());
      assertThat(actual.value()).isEqualTo(expected.value());
    }
  }

  @Test
  void shouldReadConfigurationEntryAndYieldNoRecords() {
    // given
    final var raftBytes = encodeConfigurationEntry(9L, 123456L, List.of("0", "1"), List.of("0"));
    final var journalBytes = encodeJournalRecord(12L, -1L, raftBytes);

    // when
    final var raftEntry = JournalRecord.readFrom(journalBytes).readRaftEntry();

    // then
    assertThat(raftEntry).isEqualTo(new RaftEntry.Configuration(9L, 123456L));
    assertThat(readPositions(raftEntry.records())).isEmpty();
  }

  @Test
  void shouldReadInitialEntryAndYieldNoRecords() {
    // given
    final var raftBytes = encodeInitialEntry(5L);
    final var journalBytes = encodeJournalRecord(1L, -1L, raftBytes);

    // when
    final var raftEntry = JournalRecord.readFrom(journalBytes).readRaftEntry();

    // then
    assertThat(raftEntry).isEqualTo(new RaftEntry.Initial(5L));
    assertThat(readPositions(raftEntry.records())).isEmpty();
  }

  @Test
  void shouldYieldNoRecordsForEmptyApplicationData() {
    final var emptyApp = new UnsafeBuffer(new byte[0]);
    final var raftBytes = encodeApplicationEntry(2L, 0L, 0L, emptyApp);
    assertThat(readPositions(RaftEntry.readFrom(raftBytes).records())).isEmpty();
  }

  @Test
  void shouldValidateOldMembersGroupAtExactVersion2Boundary() {
    // given: ConfigurationEntry at version 2 (the exact sinceVersion of oldMembers) missing
    // oldMembers
    final var buf = new ExpandableArrayBuffer();
    int off = 0;
    off += writeHeader(buf, off, 9, 1, 8, 2);
    buf.putLong(off, 3L, LITTLE_ENDIAN);
    buf.putByte(off + 8, (byte) EntryType.ConfigurationEntry.value());
    off += 9;
    off += writeHeader(buf, off, 8, 4, 8, 2);
    buf.putLong(off, 7777L, LITTLE_ENDIAN);
    off += 8;
    // empty newMembers group (blockLength=9, numInGroup=0), then EOF before oldMembers header
    buf.putShort(off, (short) 9, LITTLE_ENDIAN);
    buf.putByte(off + 2, (byte) 0);
    off += 3;

    final var truncated = new UnsafeBuffer(buf, 0, off);
    assertThatThrownBy(() -> RaftEntry.readFrom(truncated))
        .isInstanceOf(MalformedLogEntryException.class)
        .hasMessageContaining("oldMembers");
  }

  @Test
  void shouldRejectConfigurationEntryWithMemberBlockExceedingBuffer() {
    final var buf = new ExpandableArrayBuffer();
    int off = 0;
    off += writeHeader(buf, off, 9, 1, 8, 1);
    buf.putLong(off, 3L, LITTLE_ENDIAN);
    buf.putByte(off + 8, (byte) EntryType.ConfigurationEntry.value());
    off += 9;
    off += writeHeader(buf, off, 8, 4, 8, 1);
    buf.putLong(off, 7777L, LITTLE_ENDIAN);
    off += 8;
    // newMembers group claiming blockLength=500 with 1 entry, only 4 bytes follow
    buf.putShort(off, (short) 500, LITTLE_ENDIAN);
    buf.putByte(off + 2, (byte) 1);
    off += 3;
    buf.putInt(off, 0, LITTLE_ENDIAN);
    off += 4;

    final var malformed = new UnsafeBuffer(buf, 0, off);
    assertThatThrownBy(() -> RaftEntry.readFrom(malformed))
        .isInstanceOf(MalformedLogEntryException.class)
        .hasMessageContaining("newMembers entry");
  }

  @Test
  void shouldRejectUndersizedNonEmptyMemberBlocksAndAcceptExtendedOrEmptyBlocks() {
    // Undersized non-empty newMembers (blockLength=0 and blockLength=8 < 9)
    for (final int badBlock : new int[] {0, 8}) {
      final var badNew = encodeRawConfigEntry(2, badBlock, 1, 9, 0);
      assertThatThrownBy(() -> RaftEntry.readFrom(badNew))
          .as("newMembers badBlock=%d", badBlock)
          .isInstanceOf(MalformedLogEntryException.class)
          .hasMessageContaining("newMembers block of at least 9 bytes");
    }

    // Undersized non-empty oldMembers (blockLength=0 and blockLength=8 < 9)
    for (final int badBlock : new int[] {0, 8}) {
      final var badOld = encodeRawConfigEntry(2, 9, 1, badBlock, 1);
      assertThatThrownBy(() -> RaftEntry.readFrom(badOld))
          .as("oldMembers badBlock=%d", badBlock)
          .isInstanceOf(MalformedLogEntryException.class)
          .hasMessageContaining("oldMembers block of at least 9 bytes");
    }

    // Empty member groups with blockLength=0 are accepted
    assertThat(RaftEntry.readFrom(encodeRawConfigEntry(2, 0, 0, 0, 0)))
        .isEqualTo(new RaftEntry.Configuration(3L, 7777L));

    // Forward-compatible extended member blocks (blockLength=16 > 9) are accepted
    assertThat(RaftEntry.readFrom(encodeRawConfigEntry(4, 16, 1, 16, 1)))
        .isEqualTo(new RaftEntry.Configuration(3L, 7777L));
  }

  @Test
  void shouldValidateConfigurationMemberTypesAcrossKnownAndFutureVersions() {
    // NULL_VAL (255) is rejected for both newMembers and oldMembers at known (v4) and future (v5)
    // versions
    for (final int version : new int[] {2, 4, 5}) {
      final var nullNew = encodeRawConfigEntryWithTypes(version, MemberType.NULL_VAL.value(), 0);
      assertThatThrownBy(() -> RaftEntry.readFrom(nullNew))
          .as("newMembers NULL_VAL v%d", version)
          .isInstanceOf(MalformedLogEntryException.class)
          .hasMessageContaining("newMembers member type");

      final var nullOld =
          encodeRawConfigEntryWithTypes(
              version, MemberType.ACTIVE.value(), MemberType.NULL_VAL.value());
      assertThatThrownBy(() -> RaftEntry.readFrom(nullOld))
          .as("oldMembers NULL_VAL v%d", version)
          .isInstanceOf(MalformedLogEntryException.class)
          .hasMessageContaining("oldMembers member type");
    }

    // Undefined member type (99) is rejected for known versions (v2, v4) in both groups
    for (final int version : new int[] {2, 4}) {
      final var unknownNew = encodeRawConfigEntryWithTypes(version, 99, 0);
      assertThatThrownBy(() -> RaftEntry.readFrom(unknownNew))
          .as("newMembers unknown v%d", version)
          .isInstanceOf(MalformedLogEntryException.class)
          .hasMessageContaining("newMembers member type");

      final var unknownOld = encodeRawConfigEntryWithTypes(version, MemberType.ACTIVE.value(), 99);
      assertThatThrownBy(() -> RaftEntry.readFrom(unknownOld))
          .as("oldMembers unknown v%d", version)
          .isInstanceOf(MalformedLogEntryException.class)
          .hasMessageContaining("oldMembers member type");
    }

    // Forward-compatible future version (v5 > SCHEMA_VERSION 4) accepts new enum values,
    // while still rejecting a truncated memberId
    assertThat(RaftEntry.readFrom(encodeRawConfigEntryWithTypes(5, 99, 98)))
        .isEqualTo(new RaftEntry.Configuration(3L, 7777L));
    final var validV5 = encodeRawConfigEntryWithTypes(5, 99, 98);
    assertThatThrownBy(
            () -> RaftEntry.readFrom(new UnsafeBuffer(validV5, 0, validV5.capacity() - 1)))
        .isInstanceOf(MalformedLogEntryException.class)
        .hasMessageContaining("memberId");
  }

  @Test
  void shouldRejectTrailingBytesForKnownSchemaVersions() {
    // 1. Shortening applicationDataLength to the aligned end of record 1 in a 2-record batch must
    // NOT silently drop record 2
    final var twoRecords =
        encodeRecords(
            List.of(
                new TestRecord(1, -1, 10, false, new byte[4], new byte[4]),
                new TestRecord(2, 1, 20, false, new byte[4], new byte[4])),
            1L);
    final var appEntry = encodeApplicationEntry(4L, 1L, 2L, twoRecords);
    final int firstRecordAlignedLen = twoRecords.capacity() / 2;
    // applicationData length prefix sits at: RaftLogEntry(8+9) + ApplicationEntry(8+16) = 41
    appEntry.putInt(41, firstRecordAlignedLen, LITTLE_ENDIAN);
    assertThatThrownBy(() -> RaftEntry.readFrom(appEntry))
        .isInstanceOf(MalformedLogEntryException.class)
        .hasMessageContaining("application entry")
        .hasMessageContaining("trailing bytes");

    // 2. Trailing byte after JournalRecord (known v1)
    final var journal = encodeJournalRecord(1L, -1L, encodeInitialEntry(2L));
    assertThatThrownBy(() -> JournalRecord.readFrom(appendTrailingByte(journal)))
        .isInstanceOf(MalformedLogEntryException.class)
        .hasMessageContaining("journal record")
        .hasMessageContaining("trailing bytes");

    // 3. Trailing byte after InitialEntry (known v4)
    final var initial = encodeInitialEntry(2L);
    assertThatThrownBy(() -> RaftEntry.readFrom(appendTrailingByte(initial)))
        .isInstanceOf(MalformedLogEntryException.class)
        .hasMessageContaining("initial entry")
        .hasMessageContaining("trailing bytes");

    // 4. Trailing byte after ConfigurationEntry (known v4)
    final var config = encodeConfigurationEntry(2L, 100L, List.of("0"), List.of());
    assertThatThrownBy(() -> RaftEntry.readFrom(appendTrailingByte(config)))
        .isInstanceOf(MalformedLogEntryException.class)
        .hasMessageContaining("configuration entry")
        .hasMessageContaining("trailing bytes");
  }

  private static DirectBuffer appendTrailingByte(final DirectBuffer original) {
    final var extended = new byte[original.capacity() + 1];
    original.getBytes(0, extended, 0, original.capacity());
    extended[original.capacity()] = 0x42;
    return new UnsafeBuffer(extended);
  }

  private static DirectBuffer encodeRawConfigEntryWithTypes(
      final int version, final int newType, final int oldType) {
    final var buf = new ExpandableArrayBuffer();
    int off = 0;
    off += writeHeader(buf, off, 9, 1, 8, version);
    buf.putLong(off, 3L, LITTLE_ENDIAN);
    buf.putByte(off + 8, (byte) EntryType.ConfigurationEntry.value());
    off += 9;
    off += writeHeader(buf, off, 8, 4, 8, version);
    buf.putLong(off, 7777L, LITTLE_ENDIAN);
    off += 8;
    off = writeSingleRawMemberGroup(buf, off, newType);
    off = writeSingleRawMemberGroup(buf, off, oldType);
    return new UnsafeBuffer(buf, 0, off);
  }

  private static int writeSingleRawMemberGroup(
      final MutableDirectBuffer buf, int off, final int memberType) {
    buf.putShort(off, (short) 9, LITTLE_ENDIAN);
    buf.putByte(off + 2, (byte) 1);
    off += 3;
    buf.putByte(off, (byte) memberType);
    off += 9;
    buf.putInt(off, 1, LITTLE_ENDIAN);
    off += 4;
    buf.putByte(off, (byte) '0');
    off += 1;
    return off;
  }

  private static DirectBuffer encodeRawConfigEntry(
      final int version,
      final int newBlockLength,
      final int newCount,
      final int oldBlockLength,
      final int oldCount) {
    final var buf = new ExpandableArrayBuffer();
    int off = 0;
    off += writeHeader(buf, off, 9, 1, 8, version);
    buf.putLong(off, 3L, LITTLE_ENDIAN);
    buf.putByte(off + 8, (byte) EntryType.ConfigurationEntry.value());
    off += 9;
    off += writeHeader(buf, off, 8, 4, 8, version);
    buf.putLong(off, 7777L, LITTLE_ENDIAN);
    off += 8;
    off = writeRawMemberGroup(buf, off, newBlockLength, newCount);
    off = writeRawMemberGroup(buf, off, oldBlockLength, oldCount);
    return new UnsafeBuffer(buf, 0, off);
  }

  private static int writeRawMemberGroup(
      final MutableDirectBuffer buf, int off, final int blockLength, final int count) {
    buf.putShort(off, (short) blockLength, LITTLE_ENDIAN);
    buf.putByte(off + 2, (byte) count);
    off += 3;
    for (int i = 0; i < count; i++) {
      off += blockLength;
      buf.putInt(off, 1, LITTLE_ENDIAN);
      off += 4;
      buf.putByte(off, (byte) '0');
      off += 1;
    }
    return off;
  }

  @Test
  void shouldRejectEveryTruncationOfJournalRecord() {
    final var appData =
        encodeRecords(List.of(new TestRecord(1, 2, 3, false, new byte[12], new byte[5])), 1L);
    final var journalBytes =
        encodeJournalRecord(5L, 1L, encodeApplicationEntry(3L, 1L, 1L, appData));

    for (int len = 0; len < journalBytes.capacity(); len++) {
      final var truncated = new UnsafeBuffer(journalBytes, 0, len);
      assertThatThrownBy(() -> JournalRecord.readFrom(truncated))
          .as("truncated journal record of length %d/%d", len, journalBytes.capacity())
          .isInstanceOf(MalformedLogEntryException.class);
    }
  }

  @Test
  void shouldRejectEveryTruncationOfApplicationRaftEntry() {
    final var appData =
        encodeRecords(List.of(new TestRecord(1, 2, 3, false, new byte[10], new byte[7])), 1L);
    final var raftBytes = encodeApplicationEntry(3L, 1L, 1L, appData);

    for (int len = 0; len < raftBytes.capacity(); len++) {
      final var truncated = new UnsafeBuffer(raftBytes, 0, len);
      assertThatThrownBy(() -> RaftEntry.readFrom(truncated))
          .as("truncated application Raft entry of length %d/%d", len, raftBytes.capacity())
          .isInstanceOf(MalformedLogEntryException.class);
    }
  }

  @Test
  void shouldRejectEveryTruncationOfConfigurationRaftEntry() {
    final var raftBytes =
        encodeConfigurationEntry(4L, 999L, List.of("node-0", "node-1"), List.of("node-0"));

    for (int len = 0; len < raftBytes.capacity(); len++) {
      final var truncated = new UnsafeBuffer(raftBytes, 0, len);
      assertThatThrownBy(() -> RaftEntry.readFrom(truncated))
          .as("truncated configuration Raft entry of length %d/%d", len, raftBytes.capacity())
          .isInstanceOf(MalformedLogEntryException.class);
    }
  }

  @Test
  void shouldRejectEveryTruncationOfInitialRaftEntry() {
    final var raftBytes = encodeInitialEntry(4L);

    for (int len = 0; len < raftBytes.capacity(); len++) {
      final var truncated = new UnsafeBuffer(raftBytes, 0, len);
      assertThatThrownBy(() -> RaftEntry.readFrom(truncated))
          .as("truncated initial Raft entry of length %d/%d", len, raftBytes.capacity())
          .isInstanceOf(MalformedLogEntryException.class);
    }
  }

  @Test
  void shouldRejectEveryTruncationOfApplicationDataIncludingAlignmentPadding() {
    // Record 1: 1 byte metadata + 2 bytes value -> recordLength = 55, alignedLength = 56 (1 padding
    // byte)
    // Record 2: 3 bytes metadata + 4 bytes value -> recordLength = 59, alignedLength = 64 (5
    // padding bytes)
    final var appData =
        encodeRecords(
            List.of(
                new TestRecord(1, -1, 10, false, new byte[1], new byte[2]),
                new TestRecord(2, 1, 20, true, new byte[3], new byte[4])),
            1L);
    final int firstRecordAlignedLength = 56;

    for (int len = 1; len < appData.capacity(); len++) {
      final var truncated = new UnsafeBuffer(appData, 0, len);
      if (len == firstRecordAlignedLength) {
        // Exact aligned boundary is a valid 1-record prefix
        assertThat(readPositions(RawLogRecord.readFrom(truncated))).containsExactly(1L);
      } else {
        assertThatThrownBy(() -> readPositions(RawLogRecord.readFrom(truncated)))
            .as("truncated applicationData of length %d/%d", len, appData.capacity())
            .isInstanceOf(MalformedLogEntryException.class);
      }
    }
  }

  @Test
  void shouldSupportForwardCompatibleExtendedBlocksAndTrailingFields() {
    // given: RecordData (block 24, v5), RaftLogEntry (block 17, v9), ApplicationEntry (block 32,
    // v9)
    final var appData =
        encodeRecords(
            List.of(new TestRecord(77, -1, 555, false, new byte[] {1, 2}, new byte[] {3})), 9L);

    // ApplicationEntry with extended block (32 instead of 16) + 4 trailing bytes (e.g. new varData)
    final var appEntryBuf = new ExpandableArrayBuffer();
    int off = 0;
    off += writeHeader(appEntryBuf, off, 32, 2, 8, 9);
    appEntryBuf.putLong(off, 9L, LITTLE_ENDIAN);
    appEntryBuf.putLong(off + 8, 9L, LITTLE_ENDIAN);
    off += 32;
    appEntryBuf.putInt(off, appData.capacity(), LITTLE_ENDIAN);
    off += 4;
    appEntryBuf.putBytes(off, appData, 0, appData.capacity());
    off += appData.capacity();
    appEntryBuf.putInt(off, 0xCAFEBABE, LITTLE_ENDIAN);
    off += 4;

    // RaftLogEntry with extended block (17 instead of 9)
    final var raftBuf = new ExpandableArrayBuffer();
    int rOff = 0;
    rOff += writeHeader(raftBuf, rOff, 17, 1, 8, 9);
    raftBuf.putLong(rOff, 11L, LITTLE_ENDIAN);
    raftBuf.putByte(rOff + 8, (byte) EntryType.ApplicationEntry.value());
    rOff += 17;
    raftBuf.putBytes(rOff, appEntryBuf, 0, off);
    rOff += off;

    // RecordData with extended block (24 instead of 16) + 8 trailing bytes
    final var journalBuf = new ExpandableArrayBuffer();
    int jOff = 0;
    jOff += writeHeader(journalBuf, jOff, 24, 2, 7, 5);
    journalBuf.putLong(jOff, 99L, LITTLE_ENDIAN);
    journalBuf.putLong(jOff + 8, 9L, LITTLE_ENDIAN);
    jOff += 24;
    journalBuf.putInt(jOff, rOff, LITTLE_ENDIAN);
    jOff += 4;
    journalBuf.putBytes(jOff, raftBuf, 0, rOff);
    jOff += rOff;
    journalBuf.putLong(jOff, 0x1122334455667788L, LITTLE_ENDIAN);
    jOff += 8;

    // when
    final var journal = JournalRecord.readFrom(new UnsafeBuffer(journalBuf, 0, jOff));
    final var raft = journal.readRaftEntry();
    final var positions = readPositions(raft.records());

    // then
    assertThat(journal.index()).isEqualTo(99L);
    assertThat(journal.asqn()).isEqualTo(9L);
    assertThat(raft.term()).isEqualTo(11L);
    assertThat(positions).containsExactly(9L);
  }

  @Test
  void shouldSupportBackwardCompatibleConfigurationEntryV1WithoutOldMembers() {
    // given: ConfigurationEntry version 1 (only newMembers, no oldMembers group)
    final var buf = new ExpandableArrayBuffer();
    int off = 0;
    off += writeHeader(buf, off, 9, 1, 8, 1);
    buf.putLong(off, 3L, LITTLE_ENDIAN);
    buf.putByte(off + 8, (byte) EntryType.ConfigurationEntry.value());
    off += 9;
    off += writeHeader(buf, off, 8, 4, 8, 1);
    buf.putLong(off, 7777L, LITTLE_ENDIAN);
    off += 8;
    // newMembers group: blockLength=9, numInGroup=1
    buf.putShort(off, (short) 9, LITTLE_ENDIAN);
    buf.putByte(off + 2, (byte) 1);
    off += 3;
    buf.putByte(off, (byte) MemberType.ACTIVE.value());
    buf.putLong(off + 1, 555L, LITTLE_ENDIAN);
    off += 9;
    buf.putInt(off, 1, LITTLE_ENDIAN);
    off += 4;
    buf.putByte(off, (byte) '0');
    off += 1;

    // when
    final var entry = RaftEntry.readFrom(new UnsafeBuffer(buf, 0, off));

    // then
    assertThat(entry).isEqualTo(new RaftEntry.Configuration(3L, 7777L));
  }

  @Test
  void shouldSupportBackwardCompatibleLogEntryDescriptorV0() {
    // given: version=0 uses 16-bit metadata length
    final var buf = new ExpandableArrayBuffer();
    final int message = DataFrameDescriptor.messageOffset(0);
    buf.putShort(LogEntryDescriptor.versionOffset(message), (short) 0, LITTLE_ENDIAN);
    LogEntryDescriptor.setPosition(buf, message, 55L);
    LogEntryDescriptor.setSourceEventPosition(buf, message, -1L);
    LogEntryDescriptor.setKey(buf, message, 12L);
    LogEntryDescriptor.setTimestamp(buf, message, 900L);
    // put garbage in high 2 bytes of the 4-byte metadataLength slot; v0 must only read low 2 bytes
    buf.putInt(LogEntryDescriptor.metadataLengthOffset(message), 0x7FFF_0004, LITTLE_ENDIAN);
    final int recordLength =
        DataFrameDescriptor.framedLength(LogEntryDescriptor.headerLength(4) + 3);
    DataFrameDescriptor.write(buf, 0, recordLength);
    final int aligned = DataFrameDescriptor.alignedLength(recordLength);
    buf.checkLimit(aligned);

    // when
    final var captured = new ArrayList<CapturedRecord>();
    try (var cursor = RawLogRecord.readFrom(new UnsafeBuffer(buf, 0, aligned))) {
      for (RawLogRecord r; (r = cursor.next()) != null; ) {
        captured.add(CapturedRecord.of(r));
      }
    }

    // then
    assertThat(captured).hasSize(1);
    assertThat(captured.getFirst().version()).isEqualTo((short) 0);
    assertThat(captured.getFirst().position()).isEqualTo(55L);
    assertThat(captured.getFirst().metadata()).hasSize(4);
    assertThat(captured.getFirst().value()).hasSize(3);
  }

  @Test
  void shouldAllowEarlyStopAndCloseWithoutReadingLaterRecords() {
    // given: 2 valid records followed by truncated garbage; stopping after record 2 must not touch
    // it
    final var validTwo =
        encodeRecords(
            List.of(
                new TestRecord(1, -1, 10, false, new byte[4], new byte[4]),
                new TestRecord(2, 1, 20, false, new byte[4], new byte[4])),
            10L);
    final var withTrailingGarbage = new ExpandableArrayBuffer();
    withTrailingGarbage.putBytes(0, validTwo, 0, validTwo.capacity());
    withTrailingGarbage.putInt(validTwo.capacity(), 99999, LITTLE_ENDIAN);
    final var appData = new UnsafeBuffer(withTrailingGarbage, 0, validTwo.capacity() + 4);
    final var raftEntry = encodeApplicationEntry(4L, 10L, 11L, appData);
    final var journalRecord = encodeJournalRecord(1L, 10L, raftEntry);

    // when: stop after reading 2 records through each layer's cursor, and verify close() yields
    // null
    for (final var cursor :
        List.of(
            RawLogRecord.readFrom(appData),
            RaftEntry.readFrom(raftEntry).records(),
            JournalRecord.readFrom(journalRecord).readRaftEntry().records())) {
      final var positions = new ArrayList<Long>();
      try (cursor) {
        for (RawLogRecord record; (record = cursor.next()) != null; ) {
          positions.add(record.position());
          if (positions.size() == 2) {
            break;
          }
        }
      }
      assertThat(positions).containsExactly(10L, 11L);
      assertThat(cursor.next()).isNull();
    }

    // and failing on record 3 does not advance past the malformed byte
    try (var cursor = RawLogRecord.readFrom(appData)) {
      assertThat(cursor.next()).isNotNull();
      assertThat(cursor.next()).isNotNull();
      assertThatThrownBy(cursor::next).isInstanceOf(MalformedLogEntryException.class);
      assertThatThrownBy(cursor::next).isInstanceOf(MalformedLogEntryException.class);
    }
  }

  @Test
  void shouldRejectMetadataLengthIntegerOverflow() {
    // given: metadataLength = Integer.MAX_VALUE would overflow HEADER_LENGTH + headerLength(meta)
    final var appData =
        encodeRecords(List.of(new TestRecord(1, -1, 10, false, new byte[4], new byte[4])), 1L);
    final int message = DataFrameDescriptor.messageOffset(0);
    LogEntryDescriptor.setMetadataLength(appData, message, Integer.MAX_VALUE);

    // when, then
    assertThatThrownBy(() -> readPositions(RawLogRecord.readFrom(appData)))
        .isInstanceOf(MalformedLogEntryException.class);
  }

  @Test
  void shouldRejectNegativeAndTooSmallAndOverflowingRecordLengths() {
    final var appData =
        encodeRecords(List.of(new TestRecord(1, -1, 10, false, new byte[4], new byte[4])), 1L);

    for (final int badLength : new int[] {Integer.MIN_VALUE, -1, 0, 51, Integer.MAX_VALUE - 3}) {
      appData.putInt(DataFrameDescriptor.lengthOffset(0), badLength, LITTLE_ENDIAN);
      assertThatThrownBy(() -> readPositions(RawLogRecord.readFrom(appData)))
          .as("bad recordLength=%d", badLength)
          .isInstanceOf(MalformedLogEntryException.class);
    }
  }

  @Test
  void shouldRejectNegativeMetadataLength() {
    final var appData =
        encodeRecords(List.of(new TestRecord(1, -1, 10, false, new byte[4], new byte[4])), 1L);
    LogEntryDescriptor.setMetadataLength(appData, DataFrameDescriptor.messageOffset(0), -1);

    assertThatThrownBy(() -> readPositions(RawLogRecord.readFrom(appData)))
        .isInstanceOf(MalformedLogEntryException.class);
  }

  @Test
  void shouldRejectMetadataLengthExceedingRecordPayload() {
    final var appData =
        encodeRecords(List.of(new TestRecord(1, -1, 10, false, new byte[4], new byte[4])), 1L);
    LogEntryDescriptor.setMetadataLength(appData, DataFrameDescriptor.messageOffset(0), 9);

    assertThatThrownBy(() -> readPositions(RawLogRecord.readFrom(appData)))
        .isInstanceOf(MalformedLogEntryException.class);
  }

  @Test
  void shouldRejectUnknownRaftEntryType() {
    final var raftBytes = encodeInitialEntry(1L);
    raftBytes.putByte(8 + 8, (byte) 9);

    assertThatThrownBy(() -> RaftEntry.readFrom(raftBytes))
        .isInstanceOf(MalformedLogEntryException.class)
        .hasMessage("Expected a Raft entry of type 0, 1 or 2, but got type 9");
  }

  @Test
  void shouldRejectWrongSchemaOrTemplate() {
    final var raftBytes = encodeInitialEntry(1L);
    assertThatThrownBy(() -> JournalRecord.readFrom(raftBytes))
        .isInstanceOf(MalformedLogEntryException.class)
        .hasMessage(
            "Expected a journal record (schema 7, template 2), but got schema 8, template 1");
  }

  @Test
  void shouldRejectUndersizedBlockLength() {
    final var journalBytes = encodeJournalRecord(1L, 1L, encodeInitialEntry(1L));
    journalBytes.putShort(0, (short) 15, LITTLE_ENDIAN);

    assertThatThrownBy(() -> JournalRecord.readFrom(journalBytes))
        .isInstanceOf(MalformedLogEntryException.class)
        .hasMessageContaining("block of at least 16 bytes, but got 15 bytes");
  }

  @Provide
  Arbitrary<List<TestRecord>> records() {
    final var record =
        Combinators.combine(
                Arbitraries.longs().between(-1, Long.MAX_VALUE / 2),
                Arbitraries.longs().between(-1, Long.MAX_VALUE / 2),
                Arbitraries.longs().between(0, Long.MAX_VALUE / 2),
                Arbitraries.of(true, false),
                Arbitraries.bytes().array(byte[].class).ofMinSize(0).ofMaxSize(40),
                Arbitraries.bytes().array(byte[].class).ofMinSize(0).ofMaxSize(120))
            .as(TestRecord::new);
    return record.list().ofMinSize(1).ofMaxSize(15);
  }

  private static List<Long> readPositions(final RawLogRecordCursor<RuntimeException> cursor) {
    final var positions = new ArrayList<Long>();
    try (cursor) {
      for (RawLogRecord record; (record = cursor.next()) != null; ) {
        positions.add(record.position());
      }
    }
    return positions;
  }

  private static int writeHeader(
      final MutableDirectBuffer buffer,
      final int offset,
      final int blockLength,
      final int templateId,
      final int schemaId,
      final int version) {
    final var header = new MessageHeaderEncoder();
    header
        .wrap(buffer, offset)
        .blockLength(blockLength)
        .templateId(templateId)
        .schemaId(schemaId)
        .version(version);
    return header.encodedLength();
  }

  private static MutableDirectBuffer encodeJournalRecord(
      final long index, final long asqn, final DirectBuffer raftEntry) {
    final var buffer = new ExpandableArrayBuffer();
    final var header = new MessageHeaderEncoder();
    final var encoder = new RecordDataEncoder();
    encoder
        .wrapAndApplyHeader(buffer, 0, header)
        .index(index)
        .asqn(asqn)
        .putData(raftEntry, 0, raftEntry.capacity());
    return new UnsafeBuffer(buffer, 0, header.encodedLength() + encoder.encodedLength());
  }

  private static MutableDirectBuffer encodeApplicationEntry(
      final long term,
      final long lowestAsqn,
      final long highestAsqn,
      final DirectBuffer applicationData) {
    final var buffer = new ExpandableArrayBuffer();
    final var header = new io.atomix.raft.storage.serializer.MessageHeaderEncoder();
    final var raftEncoder = new RaftLogEntryEncoder();
    raftEncoder.wrapAndApplyHeader(buffer, 0, header).term(term).type(EntryType.ApplicationEntry);
    final int appOffset = header.encodedLength() + raftEncoder.encodedLength();
    final var appEncoder = new ApplicationEntryEncoder();
    appEncoder
        .wrapAndApplyHeader(buffer, appOffset, header)
        .lowestAsqn(lowestAsqn)
        .highestAsqn(highestAsqn)
        .putApplicationData(applicationData, 0, applicationData.capacity());
    return new UnsafeBuffer(
        buffer, 0, appOffset + header.encodedLength() + appEncoder.encodedLength());
  }

  private static MutableDirectBuffer encodeConfigurationEntry(
      final long term,
      final long timestamp,
      final List<String> newMembers,
      final List<String> oldMembers) {
    final var buffer = new ExpandableArrayBuffer();
    final var header = new io.atomix.raft.storage.serializer.MessageHeaderEncoder();
    final var raftEncoder = new RaftLogEntryEncoder();
    raftEncoder.wrapAndApplyHeader(buffer, 0, header).term(term).type(EntryType.ConfigurationEntry);
    final int cfgOffset = header.encodedLength() + raftEncoder.encodedLength();
    final var cfgEncoder = new ConfigurationEntryEncoder();
    cfgEncoder.wrapAndApplyHeader(buffer, cfgOffset, header).timestamp(timestamp);
    final var newEnc = cfgEncoder.newMembersCount(newMembers.size());
    for (final var member : newMembers) {
      final var bytes = member.getBytes(StandardCharsets.UTF_8);
      newEnc.next().type(MemberType.ACTIVE).updated(timestamp).putMemberId(bytes, 0, bytes.length);
    }
    final var oldEnc = cfgEncoder.oldMembersCount(oldMembers.size());
    for (final var member : oldMembers) {
      final var bytes = member.getBytes(StandardCharsets.UTF_8);
      oldEnc.next().type(MemberType.ACTIVE).updated(timestamp).putMemberId(bytes, 0, bytes.length);
    }
    return new UnsafeBuffer(
        buffer, 0, cfgOffset + header.encodedLength() + cfgEncoder.encodedLength());
  }

  private static MutableDirectBuffer encodeInitialEntry(final long term) {
    final var buffer = new ExpandableArrayBuffer();
    final var header = new io.atomix.raft.storage.serializer.MessageHeaderEncoder();
    final var raftEncoder = new RaftLogEntryEncoder();
    raftEncoder.wrapAndApplyHeader(buffer, 0, header).term(term).type(EntryType.InitialEntry);
    return new UnsafeBuffer(buffer, 0, header.encodedLength() + raftEncoder.encodedLength());
  }

  private static MutableDirectBuffer encodeRecords(
      final List<TestRecord> records, final long firstPosition) {
    final var buffer = new ExpandableArrayBuffer();
    int offset = 0;
    for (int i = 0; i < records.size(); i++) {
      final var r = records.get(i);
      final int message = DataFrameDescriptor.messageOffset(offset);
      LogEntryDescriptor.setVersion(buffer, message);
      LogEntryDescriptor.skipProcessing(buffer, message, r.skipProcessing());
      LogEntryDescriptor.zeroReserved(buffer, message);
      LogEntryDescriptor.setPosition(buffer, message, firstPosition + i);
      LogEntryDescriptor.setSourceEventPosition(buffer, message, r.sourceRecordPosition());
      LogEntryDescriptor.setKey(buffer, message, r.key());
      LogEntryDescriptor.setTimestamp(buffer, message, r.timestamp());
      LogEntryDescriptor.setMetadataLength(buffer, message, r.metadata().length);
      buffer.putBytes(LogEntryDescriptor.metadataOffset(message), r.metadata());
      buffer.putBytes(LogEntryDescriptor.valueOffset(message, r.metadata().length), r.value());
      final int recordLength =
          DataFrameDescriptor.framedLength(
              LogEntryDescriptor.headerLength(r.metadata().length) + r.value().length);
      DataFrameDescriptor.write(buffer, offset, recordLength);
      offset += DataFrameDescriptor.alignedLength(recordLength);
    }
    buffer.checkLimit(offset);
    return new UnsafeBuffer(buffer, 0, offset);
  }

  record TestRecord(
      long key,
      long sourceRecordPosition,
      long timestamp,
      boolean skipProcessing,
      byte[] metadata,
      byte[] value) {}

  record CapturedRecord(
      short version,
      boolean shouldSkipProcessing,
      long position,
      long sourceRecordPosition,
      long key,
      long timestamp,
      byte[] metadata,
      byte[] value) {

    static CapturedRecord of(final RawLogRecord record) {
      final var meta = new byte[record.metadataLength()];
      record.metadataBuffer().getBytes(record.metadataOffset(), meta);
      final var val = new byte[record.valueLength()];
      record.valueBuffer().getBytes(record.valueOffset(), val);
      return new CapturedRecord(
          record.version(),
          record.shouldSkipProcessing(),
          record.position(),
          record.sourceRecordPosition(),
          record.key(),
          record.timestamp(),
          meta,
          val);
    }
  }
}
