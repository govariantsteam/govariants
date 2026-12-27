import { ObjectId } from "mongodb";
import {
  setupTestDb,
  teardownTestDb,
  clearTestDb,
  getTestClient,
} from "./helpers/setup";
import { generateId, ID_LENGTH, insertWithShortId } from "../id";

vi.mock("../socket_io");
vi.mock("../index");

let games: typeof import("../games");
let users: typeof import("../users");

const SHORT_ID_RE = new RegExp(`^[0-9A-Za-z]{${ID_LENGTH}}$`);

beforeAll(async () => {
  await setupTestDb();
  games = await import("../games");
  users = await import("../users");
}, 30000);

afterAll(async () => {
  await teardownTestDb();
});

beforeEach(async () => {
  await clearTestDb();
});

async function getTestDb() {
  return (await getTestClient()).db("govariants");
}

describe("short alphanumeric IDs", () => {
  it("generates 8-character base62 IDs", () => {
    const ids = new Set(Array.from({ length: 100 }, () => generateId()));
    expect(ids.size).toBe(100);
    for (const id of ids) {
      expect(id).toMatch(SHORT_ID_RE);
    }
  });

  it("retries insertWithShortId on _id collision and succeeds with the next ID", async () => {
    const db = await getTestDb();
    const coll = db.collection<{ _id: string; name: string }>("id_retry_test");
    await coll.insertOne({ _id: "taken123", name: "existing" });

    const candidates = ["taken123", "fresh456"];
    let index = 0;
    const insertedId = await insertWithShortId(
      coll,
      { name: "new" },
      () => candidates[index++],
    );

    expect(insertedId).toBe("fresh456");
    expect(await coll.findOne({ _id: "fresh456" })).toEqual({
      _id: "fresh456",
      name: "new",
    });
  });

  it("does not retry duplicate key errors on non-_id unique indexes", async () => {
    const db = await getTestDb();
    const coll = db.collection<{ _id: string; email: string }>(
      "id_unique_test",
    );
    await coll.createIndex({ email: 1 }, { unique: true });
    await coll.insertOne({ _id: "first123", email: "dup@example.com" });

    const nextId = vi.fn(() => generateId());
    await expect(
      insertWithShortId(coll, { email: "dup@example.com" }, nextId),
    ).rejects.toThrow(/E11000/);
    expect(nextId).toHaveBeenCalledTimes(1);
  });

  it("issues 8-char alphanumeric IDs for new games, persistent users, and guest users", async () => {
    const persistent = await users.createUserWithUsernameAndPassword(
      "alice",
      "secret",
    );
    const guest = await users.createUserWithSessionId("sess-123");
    const game = await games.createGame("baduk", {
      width: 9,
      height: 9,
      komi: 5.5,
    });

    expect(persistent.id).toMatch(SHORT_ID_RE);
    expect(guest.id).toMatch(SHORT_ID_RE);
    expect(game.id).toMatch(SHORT_ID_RE);

    expect((await users.getUser(persistent.id))?.username).toBe("alice");
    expect((await users.getUser(guest.id))?.login_type).toBe("guest");
    expect((await games.getGame(game.id)).variant).toBe("baduk");
  });

  it("returns undefined / throws not-found cleanly on non-ObjectId missing IDs", async () => {
    expect(await users.getUser("notFound")).toBeUndefined();
    expect(await users.getUser("12charsExact")).toBeUndefined();
    await expect(games.getGame("notFound")).rejects.toThrow("Game not found");
  });

  it("coexists cleanly with legacy ObjectId games and users, sorting games by createdAt", async () => {
    const db = await getTestDb();

    const legacyUserObjectId = new ObjectId();
    const legacyUserId = legacyUserObjectId.toString();
    await db.collection("users").insertOne({
      _id: legacyUserObjectId,
      username: "legacyUser",
      password_hash: "fake",
      login_type: "persistent",
      ranking: {},
      createdAt: new Date("2025-01-01T00:00:00Z"),
    });
    const newUser = await users.createUserWithUsernameAndPassword(
      "newUser",
      "secret",
    );

    const legacyGameObjectId = new ObjectId();
    const legacyGameId = legacyGameObjectId.toString();
    await db.collection("games").insertOne({
      _id: legacyGameObjectId,
      variant: "baduk",
      config: { width: 9, height: 9, komi: 5.5 },
      moves: [],
      players: [legacyUserId, newUser.id],
      createdAt: new Date("2025-01-02T00:00:00Z"),
      phase: "play",
    });

    const newGame = await games.createGame("baduk", {
      width: 9,
      height: 9,
      komi: 5.5,
    });

    // Both legacy ObjectId and new short ID resolve via single and batch lookups
    const fetchedLegacyGame = await games.getGame(legacyGameId);
    expect(fetchedLegacyGame.id).toBe(legacyGameId);
    expect(fetchedLegacyGame.players.map((p) => p?.username)).toEqual([
      "legacyUser",
      "newUser",
    ]);

    const batchGames = await games.getGamesById([legacyGameId, newGame.id]);
    expect(batchGames.map((g) => g.id).sort()).toEqual(
      [legacyGameId, newGame.id].sort(),
    );

    const batchUsers = await users.getUsersByIds([legacyUserId, newUser.id]);
    expect(batchUsers.get(legacyUserId)?.username).toBe("legacyUser");
    expect(batchUsers.get(newUser.id)?.username).toBe("newUser");

    // Lobby listing sorts by createdAt descending so the newer short-ID game
    // appears ahead of the older ObjectId game (not behind it due to BSON type order)
    const listed = await games.getGames(10, 0);
    expect(listed.map((g) => g.id)).toEqual([newGame.id, legacyGameId]);
  });
});
