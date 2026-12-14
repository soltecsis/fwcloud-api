/*
    Copyright 2019 SOLTECSIS SOLUCIONES TECNOLOGICAS, SLU
    https://soltecsis.com
    info@soltecsis.com


    This file is part of FWCloud (https://fwcloud.net).

    FWCloud is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    FWCloud is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with FWCloud.  If not, see <https://www.gnu.org/licenses/>.
*/

const logger = require('../fonaments/abstract-application').logger;
import { EventEmitter } from 'typeorm/platform/PlatformTools';
import { ProgressSSHCmdPayload } from '../sockets/messages/socket-message';
import { StringDecoder } from 'string_decoder';

function isSudoPasswordPrompt(output: string): boolean {
  if (/\[sudo(?:: authenticate)?\]\s+(?:password|contraseña):/i.test(output)) return true;

  // A prompt with a username needs at least one non-colon character after "for ".
  const lastColon = output.lastIndexOf(':');
  return (
    lastColon !== -1 &&
    /\[sudo(?:: authenticate)?\]\s+password\s+for\s[^:]/i.test(output.slice(0, lastColon))
  );
}

export default class sshTools {
  public static uploadFileWithCommand(
    SSHconn,
    srcFile: string,
    command: string,
    sudo: boolean,
  ): Promise<void> {
    const Client = require('ssh2').Client;
    const conn = new Client();
    const prompt = '__FWCLOUD_SUDO_PASSWORD__';
    const ready = '__FWCLOUD_UPLOAD_READY__';
    const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    const remoteCommand = `${sudo ? `sudo -S -p ${quote(prompt)} ` : ''}sh -c ${quote(`printf '%s' ${quote(ready)} >&2; ${command}`)}`;

    return new Promise((resolve, reject) => {
      let stderr = '';
      let started = false;
      let passwordSent = false;
      let input: import('fs').ReadStream;
      conn
        .on('ready', () => {
          conn.exec(remoteCommand, (error, stream) => {
            if (error) {
              conn.end();
              reject(error);
              return;
            }
            stream.resume();
            stream.stderr.on('data', (data) => {
              stderr += data.toString();
              if (sudo && !passwordSent && stderr.includes(prompt)) {
                passwordSent = true;
                stream.write(`${SSHconn.password}\n`);
              }
              if (!started && stderr.includes(ready)) {
                started = true;
                input = require('fs').createReadStream(srcFile);
                input.on('error', (inputError) => {
                  stream.destroy();
                  conn.end();
                  reject(inputError);
                });
                input.pipe(stream);
              }
            });
            stream.on('error', (streamError) => {
              input?.destroy();
              conn.end();
              reject(streamError);
            });
            stream.on('close', (code) => {
              input?.destroy();
              conn.end();
              if (code === 0 && started) resolve();
              else
                reject(
                  new Error(
                    stderr.replaceAll(prompt, '').replaceAll(ready, '') || 'SSH upload failed',
                  ),
                );
            });
          });
        })
        .on('error', (error) => {
          input?.destroy();
          conn.end();
          reject(error);
        })
        .connect(SSHconn);
    });
  }

  public static uploadFile(SSHconn, srcFile, dstFile) {
    const Client = require('ssh2').Client;
    const conn = new Client();

    logger().debug('SSH Upload File: ', srcFile, dstFile);

    return new Promise((resolve, reject) => {
      conn
        .on('ready', () => {
          conn.sftp((err, sftp) => {
            if (err) return reject(err);

            const fs = require('fs'); // Use node filesystem
            const readStream = fs.createReadStream(srcFile).on('error', (error) => {
              conn.end();
              reject(error);
            });
            const writeStream = sftp.createWriteStream(dstFile).on('error', (error) => {
              conn.end();
              reject(error);
            });

            writeStream
              .on('close', () => resolve('File transferred succesfully'))
              .on('end', () => {
                conn.close();
                reject('sftp connection closed');
              });

            // initiate transfer of file
            readStream.pipe(writeStream);
          });
        })
        .on('error', (error) => {
          if (error.message) error.message = `SSH_ERROR(${error.level}): ${error.message}`;
          reject(error);
        })
        .connect(SSHconn);
    });
  }

  public static uploadStringToFile(SSHconn, str, dstFile) {
    const Client = require('ssh2').Client;
    const conn = new Client();

    return new Promise((resolve, reject) => {
      conn
        .on('ready', () => {
          conn.sftp((err, sftp) => {
            if (err) return reject(err);

            const writeStream = sftp.createWriteStream(dstFile).on('error', (error) => {
              conn.end();
              reject(error);
            });

            writeStream
              .on('close', () => resolve('File transferred succesfully'))
              .on('end', () => {
                conn.close();
                reject('sftp connection closed');
              });

            writeStream.write(str, (error) => {
              if (error) return reject(error);
              writeStream.end();
            });
          });
        })
        .on('error', (error) => {
          if (error.message) error.message = `SSH_ERROR(${error.level}): ${error.message}`;
          reject(error);
        })
        .connect(SSHconn);
    });
  }

  public static runCommand(SSHconn, cmd, eventEmitter?: EventEmitter): Promise<string> {
    const Client = require('ssh2').Client;
    const conn = new Client();
    let stdout_log = '';
    let stderr_log = '';
    let sudo_pass_sent = cmd.trim().substr(0, 5) === 'sudo ' ? false : true;
    let waitingForSudoFeedback = false;
    let sudoFeedback = '';

    return new Promise((resolve, reject) => {
      conn
        .on('ready', () => {
          conn.exec(cmd, { pty: true }, (err, stream) => {
            if (err) return reject(err);

            let prevStr = '';
            const stdoutDecoder = new StringDecoder('utf8');
            const stderrDecoder = new StringDecoder('utf8');
            const emitOutput = (str: string) => {
              if (!str) return;
              stdout_log += str;
              if (eventEmitter) {
                if (prevStr === '\r\n' && str === '\r\n')
                  eventEmitter.emit('message', new ProgressSSHCmdPayload('\r\n'));
                else if (str !== '\r\n')
                  eventEmitter.emit('message', new ProgressSSHCmdPayload(str));
                prevStr = str;
              }
            };

            stream
              .on('close', (code, signal) => {
                //console.log('Stream :: close :: code: ' + code + ', signal: ' + signal);
                if (code === null || code === undefined) {
                  eventEmitter?.emit('policy_stream_unconfirmed');
                }
                const stdoutRemainder = stdoutDecoder.end();
                const stderrRemainder = stderrDecoder.end();
                if (stdoutRemainder) emitOutput(stdoutRemainder);
                if (stderrRemainder) {
                  stderr_log += stderrRemainder;
                  eventEmitter?.emit('message', new ProgressSSHCmdPayload(stderrRemainder));
                }
                if (waitingForSudoFeedback && !sudoFeedback.includes('\b'))
                  emitOutput(sudoFeedback);
                conn.end();
                if (code === 0) resolve(stdout_log);
                else reject(new Error('STDOUT: \n' + stdout_log + '\n\nSTDERR: \n' + stderr_log));
              })
              .on('data', (data) => {
                //console.log('STDOUT: ' + data);
                const str = stdoutDecoder.write(data);
                if (!str) return;

                if (!sudo_pass_sent && isSudoPasswordPrompt(str)) {
                  stream.write(SSHconn.password + '\n');
                  sudo_pass_sent = true;
                  waitingForSudoFeedback = true;
                } else {
                  if (waitingForSudoFeedback) {
                    sudoFeedback += str;
                    const outputIndex = sudoFeedback.search(/[^*\b \r\n]/);
                    if (outputIndex === -1) return;
                    const prefix = sudoFeedback.slice(0, outputIndex);
                    emitOutput(
                      (prefix.includes('\b')
                        ? prefix.replaceAll('\b', '').replaceAll('*', '')
                        : prefix) + sudoFeedback.slice(outputIndex),
                    );
                    sudoFeedback = '';
                    waitingForSudoFeedback = false;
                  } else {
                    emitOutput(str);
                  }
                }
              })
              .stderr.on('data', (data) => {
                //console.log('STDERR: ' + data);
                const str = stderrDecoder.write(data);
                stderr_log += str;
                if (str) eventEmitter?.emit('message', new ProgressSSHCmdPayload(str));
              });
          });
        })
        .on('error', (error) => {
          eventEmitter?.emit('policy_stream_unconfirmed');
          if (error.message) error.message = `SSH_ERROR(${error.level}): ${error.message}`;
          reject(error);
        })
        .connect(SSHconn);
    });
  }
}
