import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { readBody } from "../../http/body";
import { problem } from "../../http/problem";
import type { Routes } from "../../http/routing";
import type { Clock } from "../../lib/clock";
import { parseRhythmId, rhythmDate } from "./rhythm-input";
import {
  deleteEntry,
  deleteNote,
  entryInput,
  noteInput,
  putEntry,
  putNote,
} from "./rhythm-recordings";
import { rhythmStartsOn, withLockedRhythm } from "./rhythm-store";
import { rhythmToday } from "./rhythm-today";

type RecordingKey = { id: string; date: string };

function parseRecordingKey(params: Record<string, string>): RecordingKey | Response {
  const id = parseRhythmId(params.id);
  if (id instanceof Response) return id;
  const date = rhythmDate.safeParse(params.date);
  if (!date.success) return problem(400, "The recording date must be a Civil Date.");
  return { id, date: date.data };
}

export function rhythmRecordingRoutes(db: BunSQLDatabase, clock: Clock): Routes {
  function writeRecording(
    { id, date }: RecordingKey,
    write: Parameters<typeof withLockedRhythm>[2],
  ) {
    return withLockedRhythm(db, id, async (tx, rhythm) => {
      if (date > (await rhythmToday(tx, clock))) {
        return problem(400, "A Rhythm Entry or Rhythm Note cannot use a date after today.");
      }
      if (date < (await rhythmStartsOn(tx, id))) {
        return problem(422, "The date is earlier than the Rhythm's start.");
      }
      return write(tx, rhythm);
    });
  }

  return {
    "/rhythms/:id/entries/:date": {
      PUT: async (request) => {
        const key = parseRecordingKey(request.params);
        if (key instanceof Response) return key;
        const body = await readBody(request, entryInput);
        if (body instanceof Response) return body;
        return writeRecording(key, (tx, rhythm) => putEntry(tx, rhythm, key.date, body));
      },
      DELETE: ({ params }) => {
        const key = parseRecordingKey(params);
        if (key instanceof Response) return key;
        return writeRecording(key, (tx) => deleteEntry(tx, key.id, key.date));
      },
    },
    "/rhythms/:id/notes/:date": {
      PUT: async (request) => {
        const key = parseRecordingKey(request.params);
        if (key instanceof Response) return key;
        const body = await readBody(request, noteInput);
        if (body instanceof Response) return body;
        return writeRecording(key, (tx) => putNote(tx, key.id, key.date, body.text));
      },
      DELETE: ({ params }) => {
        const key = parseRecordingKey(params);
        if (key instanceof Response) return key;
        return writeRecording(key, (tx) => deleteNote(tx, key.id, key.date));
      },
    },
  };
}
