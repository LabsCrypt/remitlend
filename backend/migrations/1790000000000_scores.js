exports.up = async (knex) => {
  await knex.schema.alterTable('scores', (table) => {
    table.string('user_id').notNullable();
    table.integer('current_score').notNullable().defaultTo(500);
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
    table.index('user_id');
  });
};

exports.down = async (knex) => {
  await knex.schema.alterTable('scores', (table) => {
    table.dropColumn('user_id');
    table.dropColumn('current_score');
    table.dropColumn('created_at');
    table.dropColumn('updated_at');
  });
};
