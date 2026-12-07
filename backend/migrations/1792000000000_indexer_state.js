exports.up = async (knex) => {
  await knex.schema.alterTable('indexer_state', (table) => {
    table.integer('last_indexed_ledger').notNullable().defaultTo(0);
    table.integer('last_indexed_cursor').notNullable().defaultTo(0);
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
    table.index('last_indexed_ledger');
    table.index('last_indexed_cursor');
  });

  await knex('indexer_state').insert({
    last_indexed_ledger: 0,
    last_indexed_cursor: 0,
    created_at: knex.fn.now(),
    updated_at: knex.fn.now(),
  });
};

exports.down = async (knex) => {
  await knex.schema.alterTable('indexer_state', (table) => {
    table.dropColumn('last_indexed_ledger');
    table.dropColumn('last_indexed_cursor');
    table.dropColumn('created_at');
    table.dropColumn('updated_at');
  });
};
