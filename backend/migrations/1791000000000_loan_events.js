exports.up = async (knex) => {
  await knex.schema.alterTable('loan_events', (table) => {
    table.string('event_id').notNullable();
    table.string('borrower').notNullable();
    table.string('loan_id').notNullable();
    table.string('event_type').notNullable();
    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
    table.index('event_id');
    table.index('borrower');
    table.index('loan_id');
    table.index('event_type');
  });
};

exports.down = async (knex) => {
  await knex.schema.alterTable('loan_events', (table) => {
    table.dropColumn('event_id');
    table.dropColumn('borrower');
    table.dropColumn('loan_id');
    table.dropColumn('event_type');
    table.dropColumn('created_at');
    table.dropColumn('updated_at');
  });
};
