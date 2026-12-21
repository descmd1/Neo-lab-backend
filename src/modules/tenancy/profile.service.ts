import { Injectable } from '@nestjs/common';
import { Database } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';
import type { AuthContext } from '../auth/auth-context.js';
import { permissionsFor } from '../auth/rbac/permissions.js';
import type { MeDto } from './dto/tenancy.dto.js';

@Injectable()
export class ProfileService {
  constructor(private readonly db: Database) {}

  async me(auth: AuthContext): Promise<MeDto> {
    const row = await this.db.withBusiness(auth.businessId, async (trx) => {
      const user = await trx
        .selectFrom('app_user')
        .select(['id', 'display_name', 'email', 'phone', 'role', 'must_change_password'])
        .where('id', '=', auth.userId)
        .executeTakeFirst();
      const business = await trx
        .selectFrom('business')
        .select(['id', 'name', 'currency', 'timezone'])
        .where('id', '=', auth.businessId)
        .executeTakeFirst();
      return user === undefined || business === undefined ? undefined : { user, business };
    });
    if (row === undefined) throw new ApiException('unauthenticated');
    return {
      user: {
        id: row.user.id,
        displayName: row.user.display_name,
        email: row.user.email,
        phone: row.user.phone,
        role: row.user.role,
        mustChangePassword: row.user.must_change_password,
      },
      business: row.business,
      permissions: permissionsFor(row.user.role),
    };
  }
}
