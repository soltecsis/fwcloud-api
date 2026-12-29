import { ArrayUnique, IsArray, IsBoolean, IsInt, IsOptional, Min } from 'class-validator';
import { CrowdSecUninstallDto } from './uninstall.dto';

export class CrowdSecClusterTopologyCancelDto extends CrowdSecUninstallDto {
  @IsArray()
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  startedNodeIds: number[];

  @IsOptional()
  @IsBoolean()
  masterStarted?: boolean;
}

export class CrowdSecClusterMachineCancelDto extends CrowdSecClusterTopologyCancelDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  centralFirewallId?: number;
}
