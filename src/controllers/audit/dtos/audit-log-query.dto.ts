import { Transform, TransformFnParams } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsISO8601,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { AuditEventType, parseAuditEventTypes } from '../../../models/audit/audit-event-type';
import type { AuditLogSortBy, AuditLogSortOrder } from '../../../models/audit/AuditLog.service';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
// Uses the raw query value: implicit conversion turns an object into "[object Object]".
const trimSearch = ({ obj, key }: TransformFnParams) => trim({ value: obj[key] });

export class AuditLogListQueryDto {
  @IsOptional()
  @Transform(({ obj, key }) => {
    const value = obj[key];
    return value === 'true' ? true : value === 'false' ? false : value;
  })
  @IsBoolean()
  exclude_confirmation_token_requests?: boolean;

  @IsOptional()
  @IsIn(['start', 'end'])
  sort_by?: AuditLogSortBy;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sort_order?: AuditLogSortOrder;

  @IsOptional()
  @Transform(({ value }) => parseAuditEventTypes(value))
  @IsArray()
  @ArrayNotEmpty()
  @IsEnum(AuditEventType, { each: true })
  event_type?: AuditEventType[];

  @IsOptional()
  @IsISO8601({ strict: true })
  @Transform(trim)
  started_at_from?: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  @Transform(trim)
  started_at_to?: string;

  @IsOptional()
  @IsString()
  @Transform(trim)
  user_name?: string;

  @IsOptional()
  @IsString()
  @Transform(trim)
  session_id?: string;

  @IsOptional()
  @IsString()
  @Transform(trim)
  fwcloud_name?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  fwcloud_id?: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @Transform(trimSearch)
  fwcloud_search?: string;

  @IsOptional()
  @IsString()
  @Transform(trim)
  firewall_name?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  firewall_id?: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @Transform(trimSearch)
  firewall_search?: string;

  @IsOptional()
  @IsString()
  @Transform(trim)
  cluster_name?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  cluster_id?: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @Transform(trimSearch)
  cluster_search?: string;

  @IsOptional()
  @IsString()
  @Transform(trim)
  source_ip?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(200)
  limit?: number;

  @IsOptional()
  @IsString()
  @Transform(trim)
  cursor?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(200)
  pageSize?: number;
}
