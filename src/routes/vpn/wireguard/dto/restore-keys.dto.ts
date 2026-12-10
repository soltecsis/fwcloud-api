import { IsNotEmpty, IsString } from 'class-validator';
import { GetDto } from './get.dto';

export class RestoreKeysDto extends GetDto {
  /** The original private key of the configuration, encrypted with the PGP key of the session. */
  @IsNotEmpty()
  @IsString()
  private_key: string;
}
