module.exports = {
  /**
   * Index games by creation time so the lobby list can sort on `createdAt`
   * instead of `_id` (which breaks once string IDs coexist with ObjectIds).
   *
   * @param db {import('mongodb').Db}
   * @param client {import('mongodb').MongoClient}
   * @returns {Promise<void>}
   */
  async up(db, client) {
    await db
      .collection("games")
      .createIndex({ createdAt: -1, _id: -1 }, { name: "game_created_at" });
  },

  /**
   * @param db {import('mongodb').Db}
   * @param client {import('mongodb').MongoClient}
   * @returns {Promise<void>}
   */
  async down(db, client) {
    await db.collection("games").dropIndex("game_created_at");
  },
};
