import request from "supertest";
import express, { Express, Request, Response, NextFunction } from "express";
import session from "express-session";
import {
  setupTestDb,
  teardownTestDb,
  clearTestDb,
  getTestClient,
} from "./helpers/setup";
import { UserResponse } from "@govariants/shared";
import { HttpError } from "../http-error";

// Mock modules BEFORE importing api - this prevents the real index.ts from loading
vi.mock("../socket_io");
vi.mock("../index");

import {
  resetMocks as resetSocketIoMocks,
  mockSocketsLeave,
} from "../__mocks__/socket_io";

/** A valid MongoDB ObjectId that doesn't exist in the test database */
const NON_EXISTENT_ID = "507f1f77bcf86cd799439011";

/** Helper to get the test database */
async function getTestDb() {
  return (await getTestClient()).db("govariants");
}

/** Creates a test game document */
function makeTestGame(overrides: Record<string, unknown> = {}) {
  return {
    variant: "baduk",
    config: { width: 9, height: 9, komi: 5.5 },
    moves: [] as unknown[],
    players: [null, null] as (null | unknown)[],
    createdAt: new Date(),
    ...overrides,
  };
}

/** Creates a test user document */
function makeTestUser(overrides: Record<string, unknown> = {}) {
  return {
    username: "testuser",
    login_type: "persistent",
    password_hash: "fake-hash",
    createdAt: new Date(),
    ...overrides,
  };
}

// Extend session type for CSRF token
declare module "express-session" {
  interface SessionData {
    csrfToken?: string;
  }
}

// We need to set up the test DB BEFORE importing modules that use the database
// TODO: Consider creating a fresh app instance per test for better isolation.
// Currently sharing one app instance - this works because Express apps are stateless,
// but hermetic tests (fresh app per test) would prevent any risk of cross-test pollution.
// If you encounter flaky tests or test order dependencies, refactor to use beforeEach.
let app: Express;
let apiRouter: typeof import("../api").router;

beforeAll(async () => {
  // Push must stay unconfigured here. A configured push module sends real
  // HTTPS requests to whatever endpoint a test happens to have stored, and
  // these keys are often exported in a shell used for manual testing.
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;

  // Set up in-memory MongoDB first
  await setupTestDb();

  // Now we can import modules that depend on the database
  const apiModule = await import("../api");
  apiRouter = apiModule.router;

  // Create test Express app
  app = createTestApp();
}, 30000); // Increase timeout for MongoDB Memory Server startup

afterAll(async () => {
  await teardownTestDb();
});

beforeEach(async () => {
  await clearTestDb();
  resetSocketIoMocks();
});

/**
 * Options for creating a test Express app.
 */
interface CreateTestAppOptions {
  /** Mock user for authenticated requests */
  mockUser?: Partial<UserResponse>;
  /** Pre-set session CSRF token (for testing CSRF validation) */
  sessionCsrfToken?: string;
}

/**
 * Creates a test Express app with the API router.
 * Optionally inject a mock user for authenticated requests.
 */
function createTestApp(options: CreateTestAppOptions = {}): Express {
  const { mockUser, sessionCsrfToken } = options;
  const testApp = express();
  testApp.use(express.json());

  // Mock session middleware
  testApp.use(
    session({
      secret: "test-secret",
      resave: false,
      saveUninitialized: true,
    }),
  );

  // Inject user and/or set up CSRF token before routes
  testApp.use((req: Request, _res: Response, next: NextFunction) => {
    if (mockUser) {
      req.user = mockUser as UserResponse;
    }

    // If a session CSRF token is provided in options, set it (for testing CSRF validation)
    if (sessionCsrfToken) {
      req.session.csrfToken = sessionCsrfToken;
    } else {
      // If the request has a CSRF-Token header, set the session token to match
      // This allows tests to pass CSRF validation by default
      const csrfHeader = req.get("CSRF-Token");
      if (csrfHeader) {
        req.session.csrfToken = csrfHeader;
      }
    }

    next();
  });

  testApp.use("/api", apiRouter);

  // Error handling middleware - mirrors the centralized handler in index.ts
  testApp.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      if (!res.headersSent) {
        const status = err instanceof HttpError ? err.status : 500;
        const message = err instanceof Error ? err.message : String(err);
        res.status(status).json(message);
      }
    },
  );

  return testApp;
}

describe("API Endpoints", () => {
  describe("GET /api/games", () => {
    it("returns an empty array when no games exist", async () => {
      const response = await request(app)
        .get("/api/games?count=10&offset=0")
        .expect(200);

      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body).toHaveLength(0);
    });

    it("returns games when they exist", async () => {
      const db = await getTestDb();
      await db.collection("games").insertOne(makeTestGame());

      const response = await request(app)
        .get("/api/games?count=10&offset=0")
        .expect(200);

      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body).toHaveLength(1);
      expect(response.body[0].variant).toBe("baduk");
    });

    it("respects count parameter", async () => {
      const db = await getTestDb();
      await db
        .collection("games")
        .insertMany(Array.from({ length: 5 }, () => makeTestGame()));

      const response = await request(app)
        .get("/api/games?count=3&offset=0")
        .expect(200);

      expect(response.body).toHaveLength(3);
    });
  });

  describe("POST /api/games", () => {
    it("rejects requests without CSRF token when session has one", async () => {
      // Create app with a pre-set CSRF token in session
      const csrfApp = createTestApp({ sessionCsrfToken: "server-csrf-token" });

      const response = await request(csrfApp)
        .post("/api/games")
        // No CSRF-Token header sent
        .send({ variant: "baduk", config: { width: 9, height: 9, komi: 5.5 } })
        .expect(401);

      expect(response.body.message).toBe("Token has not been provided.");
    });

    it("rejects unauthenticated requests", async () => {
      const response = await request(app)
        .post("/api/games")
        .set("CSRF-Token", "test-csrf-token")
        .send({ variant: "baduk", config: { width: 9, height: 9, komi: 5.5 } })
        .expect(401);

      expect(response.body).toContain("register an account");
    });

    it("returns 400 for invalid config", async () => {
      const db = await getTestDb();
      const userResult = await db.collection("users").insertOne(makeTestUser());

      const authApp = createTestApp({
        mockUser: {
          id: userResult.insertedId.toString(),
          username: "testuser",
          login_type: "persistent",
        },
      });

      const response = await request(authApp)
        .post("/api/games")
        .set("CSRF-Token", "test-csrf-token")
        .send({ variant: "baduk", config: { width: -1, height: -1, komi: 0 } })
        .expect(400);

      expect(response.body).toContain("baduk");
    });

    it("creates a game for authenticated users", async () => {
      const db = await getTestDb();
      const userResult = await db.collection("users").insertOne(makeTestUser());

      const authApp = createTestApp({
        mockUser: {
          id: userResult.insertedId.toString(),
          username: "testuser",
          login_type: "persistent",
        },
      });

      const response = await request(authApp)
        .post("/api/games")
        .set("CSRF-Token", "test-csrf-token")
        .send({ variant: "baduk", config: { width: 9, height: 9, komi: 5.5 } })
        .expect(200);

      expect(response.body.variant).toBe("baduk");
      expect(response.body.id).toMatch(/^[0-9A-Za-z]{8}$/);
    });
  });

  describe("GET /api/games/:gameId/state/initial", () => {
    // TODO: API returns 500 for non-existent game; consider returning 404 instead
    it("returns error for non-existent game", async () => {
      await request(app)
        .get(`/api/games/${NON_EXISTENT_ID}/state/initial`)
        .expect(500);
    });

    it("returns initial state for existing game", async () => {
      const db = await getTestDb();
      const result = await db.collection("games").insertOne(makeTestGame());

      const response = await request(app)
        .get(`/api/games/${result.insertedId.toString()}/state/initial`)
        .expect(200);

      expect(response.body.variant).toBe("baduk");
      expect(response.body.id).toBe(result.insertedId.toString());
    });
  });

  describe("POST /api/games/:gameId/sit/:seat", () => {
    it("stores only user ID and returns hydrated player", async () => {
      const db = await getTestDb();
      const userResult = await db.collection("users").insertOne(
        makeTestUser({
          username: "seatuser",
          ranking: { baduk: { rating: 1500, rd: 50, vol: 0.06 } },
        }),
      );
      const userId = userResult.insertedId.toString();

      const gameResult = await db
        .collection("games")
        .insertOne(makeTestGame({ players: [null, null] }));
      const gameId = gameResult.insertedId.toString();

      const authApp = createTestApp({
        mockUser: {
          id: userId,
          username: "seatuser",
          login_type: "persistent",
        },
      });

      const response = await request(authApp)
        .post(`/api/games/${gameId}/sit/0`)
        .set("CSRF-Token", "test-csrf-token")
        .expect(200);

      // API returns hydrated User objects
      expect(response.body[0]).toEqual(
        expect.objectContaining({ id: userId, username: "seatuser" }),
      );

      // DB stores only the ID string
      const dbGame = await db
        .collection("games")
        .findOne({ _id: gameResult.insertedId });
      expect(dbGame.players[0]).toBe(userId);
    });

    it("does not evict sockets when takeSeat fails", async () => {
      const db = await getTestDb();

      // Create two users
      const userA = await db
        .collection("users")
        .insertOne(makeTestUser({ username: "userA" }));
      const userB = await db
        .collection("users")
        .insertOne(makeTestUser({ username: "userB" }));

      // Create a game with userA in seat 0 (DB stores only ID strings)
      const game = await db.collection("games").insertOne(
        makeTestGame({
          players: [userA.insertedId.toString(), null],
        }),
      );
      const gameId = game.insertedId.toString();

      // userB tries to take seat 0 (already occupied by userA)
      const appB = createTestApp({
        mockUser: {
          id: userB.insertedId.toString(),
          username: "userB",
          login_type: "persistent",
        },
      });

      await request(appB)
        .post(`/api/games/${gameId}/sit/0`)
        .set("CSRF-Token", "test-csrf-token")
        .expect(409);

      expect(mockSocketsLeave).not.toHaveBeenCalled();
    });
  });

  describe("POST /api/games/:gameId/move", () => {
    it("rejects moves once the game is over", async () => {
      const db = await getTestDb();
      const user = await db
        .collection("users")
        .insertOne(makeTestUser({ username: "resigner" }));
      const userId = user.insertedId.toString();

      const game = await db.collection("games").insertOne(
        makeTestGame({
          players: [userId, userId],
          moves: [{ 0: "resign" }],
        }),
      );
      const gameId = game.insertedId.toString();

      const authApp = createTestApp({
        mockUser: {
          id: userId,
          username: "resigner",
          login_type: "persistent",
        },
      });

      await request(authApp)
        .post(`/api/games/${gameId}/move`)
        .set("CSRF-Token", "test-csrf-token")
        .send({ 0: "resign" })
        .expect(409);

      const dbGame = await db
        .collection("games")
        .findOne({ _id: game.insertedId });
      expect(dbGame.moves).toHaveLength(1);
    });
  });

  describe("GET /api/games (user filter)", () => {
    it("filters games by user ID in normalized players array", async () => {
      const db = await getTestDb();
      const userResult = await db.collection("users").insertOne(makeTestUser());
      const userId = userResult.insertedId.toString();

      // One game with the user seated, one without
      await db
        .collection("games")
        .insertOne(makeTestGame({ players: [userId, null] }));
      await db
        .collection("games")
        .insertOne(makeTestGame({ players: [null, null] }));

      const response = await request(app)
        .get(`/api/games?count=10&offset=0&user_id=${userId}`)
        .expect(200);

      expect(response.body).toHaveLength(1);
      expect(response.body[0].players[0]).toEqual(
        expect.objectContaining({ id: userId, username: "testuser" }),
      );
    });
  });

  describe("GET /api/users/:userId", () => {
    it("returns 404 for non-existent user", async () => {
      const response = await request(app)
        .get(`/api/users/${NON_EXISTENT_ID}`)
        .expect(404);

      expect(response.body).toContain("does not exist");
    });

    it("returns 404 for non-existent short user ID", async () => {
      const response = await request(app)
        .get("/api/users/AbCd1234")
        .expect(404);

      expect(response.body).toContain("does not exist");
    });

    it("returns user data for existing user", async () => {
      const db = await getTestDb();
      const result = await db.collection("users").insertOne(makeTestUser());

      const response = await request(app)
        .get(`/api/users/${result.insertedId.toString()}`)
        .expect(200);

      expect(response.body.username).toBe("testuser");
    });
  });

  describe("GET /api/admin/stats", () => {
    it("rejects anonymous requests", async () => {
      const response = await request(app).get("/api/admin/stats").expect(401);

      expect(response.body).toContain("Only admins");
    });

    it("rejects logged-in non-admins", async () => {
      const userApp = createTestApp({
        mockUser: { id: "user-id", login_type: "persistent" },
      });

      await request(userApp).get("/api/admin/stats").expect(401);
    });

    it("returns stats for admins", async () => {
      const adminApp = createTestApp({
        mockUser: { id: "admin-id", login_type: "persistent", role: "admin" },
      });
      const db = await getTestDb();
      await db.collection("games").insertOne(makeTestGame());

      const response = await request(adminApp)
        .get("/api/admin/stats")
        .expect(200);

      expect(response.body.games.total).toBe(1);
      expect(response.body.variants).toEqual([
        expect.objectContaining({ variant: "baduk", games: 1 }),
      ]);
      expect(response.body.weeklyGames).toHaveLength(12);
    });
  });
  describe("/api/notifications/push", () => {
    const USER_ID = "507f1f77bcf86cd799439011";
    const ENDPOINT = "https://push.example.com/abc?token=x&y=z";
    const SUBSCRIPTION = {
      endpoint: ENDPOINT,
      keys: { p256dh: "p256dh-value", auth: "auth-value" },
    };

    function authedApp() {
      return createTestApp({ mockUser: { id: USER_ID, username: "someone" } });
    }

    it("stores a subscription and reports it through the status route", async () => {
      const authApp = authedApp();

      await request(authApp)
        .post("/api/notifications/push/subscribe")
        .send({ subscription: SUBSCRIPTION })
        .expect(200);

      const response = await request(authApp)
        .get("/api/notifications/push/status")
        .query({ endpoint: ENDPOINT })
        .expect(200);

      expect(response.body).toEqual({ subscribed: true });
    });

    it("reports an endpoint the server does not know about", async () => {
      const response = await request(authedApp())
        .get("/api/notifications/push/status")
        .query({ endpoint: "https://push.example.com/never-seen" })
        .expect(200);

      expect(response.body).toEqual({ subscribed: false });
    });

    it("stops reporting a subscription once it is removed", async () => {
      const authApp = authedApp();

      await request(authApp)
        .post("/api/notifications/push/subscribe")
        .send({ subscription: SUBSCRIPTION })
        .expect(200);
      await request(authApp)
        .post("/api/notifications/push/unsubscribe")
        .send({ endpoint: ENDPOINT })
        .expect(200);

      const response = await request(authApp)
        .get("/api/notifications/push/status")
        .query({ endpoint: ENDPOINT })
        .expect(200);

      expect(response.body).toEqual({ subscribed: false });
    });

    it("requires an endpoint on the status route", async () => {
      await request(authedApp())
        .get("/api/notifications/push/status")
        .expect(400);
    });

    it("rejects a repeated endpoint parameter", async () => {
      // Express turns a repeated query parameter into an array, which must not
      // reach the database as one.
      await request(authedApp())
        .get("/api/notifications/push/status?endpoint=a&endpoint=b")
        .expect(400);
    });

    it("reports not subscribed rather than erroring when logged out", async () => {
      const response = await request(app)
        .get("/api/notifications/push/status")
        .query({ endpoint: ENDPOINT })
        .expect(200);

      expect(response.body).toEqual({ subscribed: false });
    });

    it("rejects a malformed subscription", async () => {
      await request(authedApp())
        .post("/api/notifications/push/subscribe")
        .send({ subscription: { endpoint: ENDPOINT } })
        .expect(500);
    });
  });
});
