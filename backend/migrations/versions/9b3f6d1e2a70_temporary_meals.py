"""temporary meals

Revision ID: 9b3f6d1e2a70
Revises: 5e1a7c2b9d40
Create Date: 2026-12-07 12:00:00.000000

"""
from alembic import op


# revision identifiers, used by Alembic.
revision = '9b3f6d1e2a70'
down_revision = '5e1a7c2b9d40'
branch_labels = None
depends_on = None


def upgrade():
    # A plan entry may now hold a one-off dish as text in `note`, without a meal.
    with op.batch_alter_table('plan_entry', schema=None) as batch_op:
        batch_op.drop_constraint('ck_plan_entry_meal_or_out', type_='check')
        batch_op.create_check_constraint(
            'ck_plan_entry_meal_or_out',
            "(eating_out = 1 AND meal_id IS NULL AND leftovers = 0)"
            " OR (eating_out = 0 AND meal_id IS NOT NULL)"
            " OR (eating_out = 0 AND meal_id IS NULL AND note IS NOT NULL)",
        )


def downgrade():
    # Temporary meals can't exist in the old schema.
    op.execute("DELETE FROM plan_entry WHERE eating_out = 0 AND meal_id IS NULL")
    with op.batch_alter_table('plan_entry', schema=None) as batch_op:
        batch_op.drop_constraint('ck_plan_entry_meal_or_out', type_='check')
        batch_op.create_check_constraint(
            'ck_plan_entry_meal_or_out',
            "(eating_out = 1 AND meal_id IS NULL AND leftovers = 0) OR (eating_out = 0 AND meal_id IS NOT NULL)",
        )
